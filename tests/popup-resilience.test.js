/**
 * @jest-environment jsdom
 *
 * Settings popup must remain usable when the Kokoro backend is unavailable (#4).
 */

const {
    loadPopupDom,
    createPopupModuleLoader,
    installDefaultPopupGlobals,
} = require('./popup-test-harness.js');

describe('popup backend-loss resilience (#4)', () => {
    let popup;
    let harness;

    // Jest module resets do not remove popup.js's document-level listeners.
    function loadPopupModule() {
        return harness.loadPopupModule();
    }

    afterEach(() => {
        harness.detachDocumentListeners();
    });

    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        jest.useRealTimers();
        loadPopupDom({ injectCss: true });
        installDefaultPopupGlobals({
            syncOverrides: { voice: 'af_sarah(0.5)+af_nicole(0.5)' },
            manifestVersion: '1.3.1',
        });
        harness = createPopupModuleLoader();
        popup = harness.loadPopupModule();
    });

    async function flushAsync() {
        await new Promise((r) => setTimeout(r, 0));
        await new Promise((r) => setTimeout(r, 0));
        await new Promise((r) => setTimeout(r, 0));
    }

    function allowOnnxSelection({ modelReady = true, dictionaryReady = true,
        voiceReady = true, revision = null } = {}) {
        const { manifestForVariant } = require('../model-catalog.js');
        const { ModelDataStore } = require('../model-data-store.js');
        const approved = revision ?? manifestForVariant('onnx', 'q8').revision;
        browser.storage.local.get.mockImplementation(async defaults => ({
            ...defaults, 'onnxValidatedRevision:q8': approved,
        }));
        browser.runtime.getURL = jest.fn(() => 'moz-extension://test/');
        global.caches = { open: jest.fn() };
        global.Response = class {};
        global.TransformStream = class {};
        jest.spyOn(ModelDataStore.prototype, 'status').mockImplementation(async manifest => ({
            ready: manifest.provider === 'dictionary' ? dictionaryReady
                : String(manifest.variant || '').startsWith('voice-') ? voiceReady
                    : modelReady,
        }));
    }

    function allowMediaPipeSelection({ modelReady = true, revision = null } = {}) {
        const { manifestForVariant } = require('../model-catalog.js');
        const { ModelDataStore } = require('../model-data-store.js');
        const approved = revision ?? manifestForVariant('mediapipe', 'cpu').revision;
        browser.storage.local.get.mockImplementation(async defaults => ({
            ...defaults, 'mediapipeValidatedRevision:cpu': approved,
        }));
        browser.runtime.getURL = jest.fn(() => 'moz-extension://test/');
        global.caches = { open: jest.fn() };
        global.Response = class {};
        global.TransformStream = class {};
        jest.spyOn(ModelDataStore.prototype, 'status').mockImplementation(async () => ({
            ready: modelReady,
        }));
    }

    /** Load popup with MediaPipe selected and a given mediaPipeVoice (#194 item 6). */
    async function loadMediaPipePopupWithVoice(mediaPipeVoice = 'af_heart') {
        allowMediaPipeSelection();
        browser.storage.sync.get.mockImplementation(async (defaults) => ({
            ...defaults,
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'mediapipe',
            mediaPipeVariant: 'cpu',
            voice: 'af_sarah(5)+af_nicole(3)+af_sky(2)',
            mediaPipeVoice,
            onnxVoiceAsset: 'voices/af.bin',
            mode: 'stream',
            theme: 'light',
        }));
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
    }

    /** Sync get/set that honors writes so rollback tests cannot mask a bad persist. */
    function useWritableSyncStore(initial) {
        const store = { ...initial };
        browser.storage.sync.get.mockImplementation(async (defaults = {}) => ({
            ...defaults,
            ...store,
        }));
        browser.storage.sync.set.mockImplementation(async (patch) => {
            Object.assign(store, patch);
        });
        return store;
    }

    /**
     * Saved MediaPipe → failed ONNX switch. Asserts selection + store stay MediaPipe
     * and no onnx persist. Returns banner text after the sticky failure is set.
     */
    async function failOnnxSwitchFromSavedMediaPipe({ modelReady }) {
        allowMediaPipeSelection({ modelReady });
        const store = useWritableSyncStore({
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'mediapipe',
            mediaPipeVariant: 'cpu',
            mode: 'stream',
            theme: 'light',
        });
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('mediapipe');
        browser.storage.sync.set.mockClear();
        const onnx = document.querySelector('input[name="ttsBackend"][value="onnx"]');
        onnx.checked = true;
        onnx.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('mediapipe');
        expect(store.ttsBackend).toBe('mediapipe');
        expect(browser.storage.sync.set.mock.calls.some(([v]) => v.ttsBackend === 'onnx'))
            .toBe(false);
        expect(popup.getStickyLocalSetupFailure()).toMatch(/ONNX/);
        return document.getElementById('localSetupMessage').textContent;
    }

    test('popup renders and settings remain editable when backend is down', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        expect(document.getElementById('apiUrl')).toBeTruthy();
        expect(document.getElementById('apiUrl').value).toContain('127.0.0.1');
        expect(document.getElementById('selectedVoices').innerHTML.length).toBeGreaterThan(0);
        expect(document.getElementById('voiceSearch')).toBeTruthy();
        expect(document.getElementById('defaultSpeed')).toBeTruthy();

        const statusEl = document.getElementById('apiStatus');
        const row = document.getElementById('apiStatusRow');
        expect(row.style.display).not.toBe('none');
        expect(statusEl.textContent).toMatch(/reach|Unable/i);
        expect(statusEl.textContent).not.toMatch(/Checking/i);
        expect(document.getElementById('retryApi').style.display).not.toBe('none');

        document.getElementById('apiUrl').value = 'http://192.168.1.10:8880/v1/';
        document.getElementById('saveApiUrl').click();
        await flushAsync();
        expect(browser.storage.sync.set).toHaveBeenCalled();
        const saved = browser.storage.sync.set.mock.calls.at(-1)[0];
        expect(saved.apiUrl).toContain('192.168.1.10');
    });

    test.each([
        ['http://192.168.1.5', 'autoScroll'],
        ['http://127.0.0.1:88', 'defaultSpeed'],
    ])('autosave keeps the stored API URL while %s is being typed (#263)', async (draft, control) => {
        browser.permissions.contains.mockResolvedValue(false);
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.storage.sync.set.mockClear();
        const input = document.getElementById('apiUrl');
        input.value = draft;
        document.getElementById(control).dispatchEvent(new Event('change'));
        await flushAsync();

        expect(browser.storage.sync.set).toHaveBeenCalledTimes(1);
        expect(browser.storage.sync.set.mock.calls[0][0]).not.toHaveProperty('apiUrl');
        expect(browser.storage.sync.set.mock.calls[0][0]).toHaveProperty(control);
        expect(input.value).toBe(draft);
        expect(document.getElementById('status').textContent).toBe('Settings saved.');
    });

    test('Retry commits the API URL and key it checks (#263)', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.storage.sync.set.mockClear();
        document.getElementById('apiUrl').value = 'https://192.168.1.10:8880/v1/';
        document.getElementById('apiKey').value = ' kok-9 ';
        document.getElementById('retryApi').click();
        await flushAsync();
        expect(browser.permissions.request).toHaveBeenCalled();
        expect(browser.storage.sync.set).toHaveBeenCalledWith({
            apiUrl: 'https://192.168.1.10:8880/v1/',
            apiKey: 'kok-9',
        });
        expect(document.getElementById('apiKey').value).toBe('kok-9');
    });

    test('invalid saved backend displays a controlled save error without reverting to FastAPI', async () => {
        browser.storage.sync.get.mockImplementation(async defaults => ({
            ...defaults, ttsBackend: 'missing-local-engine',
            apiUrl: '', voice: 'af_sarah', mode: 'stream', theme: 'light',
        }));
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        expect(document.querySelector('input[name="ttsBackend"]:checked')).toBeNull();
        browser.storage.sync.set.mockClear();
        document.getElementById('defaultSpeed').dispatchEvent(new Event('change'));
        await flushAsync();
        expect(document.getElementById('status').textContent).toMatch(/Choose a valid TTS backend/i);
        expect(browser.storage.sync.set).not.toHaveBeenCalled();
    });

    test('popup refuses to activate untested MediaPipe but keeps other settings intact', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.storage.sync.set.mockClear();

        const radio = document.querySelector('input[name="ttsBackend"][value="mediapipe"]');
        radio.checked = true;
        radio.dispatchEvent(new Event('change'));
        await flushAsync();

        expect(browser.storage.sync.set).not.toHaveBeenCalledWith({ ttsBackend: 'mediapipe' });
        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('fastapi');
        expect(document.getElementById('backendExplanation').textContent).toMatch(/Test the installed model first/i);
    });

    test('autosave cannot enable MediaPipe while its asynchronous radio test is pending', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.storage.sync.set.mockClear();

        // A checked radio is not a verified backend; generic settings writes
        // must gate it even before the radio change handler finishes.
        const radio = document.querySelector('input[name="ttsBackend"][value="mediapipe"]');
        radio.checked = true;
        document.getElementById('defaultSpeed').dispatchEvent(new Event('change'));
        await flushAsync();
        expect(browser.storage.sync.set).not.toHaveBeenCalledWith(expect.objectContaining({
            ttsBackend: 'mediapipe',
        }));
        const stored = browser.storage.sync.set.mock.calls.at(-1)[0];
        expect(stored).toHaveProperty('defaultSpeed');
        expect(stored).not.toHaveProperty('ttsBackend');
        expect(document.getElementById('status').textContent).toMatch(/MediaPipe was not activated/i);
    });

    test('stale failing MediaPipe validation cannot reset a newer server selection', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.storage.sync.set.mockClear();

        let releaseValidation;
        browser.storage.local.get.mockImplementation(() => new Promise(resolve => {
            releaseValidation = resolve;
        }));
        const mediapipe = document.querySelector('input[name="ttsBackend"][value="mediapipe"]');
        const fastapi = document.querySelector('input[name="ttsBackend"][value="fastapi"]');
        mediapipe.checked = true;
        mediapipe.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(typeof releaseValidation).toBe('function');

        fastapi.checked = true;
        fastapi.dispatchEvent(new Event('change'));
        await flushAsync();
        releaseValidation({ 'mediapipeValidatedRevision:cpu': null });
        await flushAsync();

        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('fastapi');
        expect(browser.storage.sync.set.mock.calls
            .some(([value]) => value.ttsBackend === 'mediapipe')).toBe(false);
        expect(browser.storage.sync.set.mock.calls
            .some(([value]) => value.ttsBackend === 'fastapi')).toBe(true);
    });

    test('refuses untested ONNX q8 in popup radio selection and generic autosave', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.storage.sync.set.mockClear();
        const onnx = document.querySelector('input[name="ttsBackend"][value="onnx"]');
        onnx.checked = true;
        onnx.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('fastapi');
        expect(browser.storage.sync.set.mock.calls.some(([v]) => v.ttsBackend === 'onnx')).toBe(false);
        expect(document.getElementById('backendExplanation').textContent)
            .toMatch(/Test ONNX q8 with English text first/);

        onnx.checked = true; // Autosave must not bypass the same gate.
        document.getElementById('defaultSpeed').dispatchEvent(new Event('change'));
        await flushAsync();
        expect(browser.storage.sync.set.mock.calls.some(([v]) => v.ttsBackend === 'onnx')).toBe(false);
        expect(browser.storage.sync.set.mock.calls.some(([v]) =>
            v.defaultSpeed !== undefined && !Object.hasOwn(v, 'ttsBackend'))).toBe(true);
    });

    test.each([
        { modelReady: false, dictionaryReady: true },
        { modelReady: true, dictionaryReady: false },
        { modelReady: true, dictionaryReady: true, revision: '0'.repeat(40) },
    ])('blocks ONNX if required model, dictionary or revision is missing: %j', async options => {
        allowOnnxSelection(options);
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.storage.sync.set.mockClear();
        const onnx = document.querySelector('input[name="ttsBackend"][value="onnx"]');
        onnx.checked = true;
        onnx.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('fastapi');
        expect(browser.storage.sync.set.mock.calls.some(([v]) => v.ttsBackend === 'onnx')).toBe(false);
    });

    test('serializes backend writes when an earlier storage operation is delayed', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        const completed = [];
        let resolveFirst;
        browser.storage.sync.set.mockReset();
        browser.storage.sync.set.mockImplementation(settings => {
            if (!resolveFirst) {
                return new Promise(resolve => {
                    resolveFirst = () => { completed.push(settings.ttsBackend); resolve(); };
                });
            }
            completed.push(settings.ttsBackend);
            return Promise.resolve();
        });

        allowOnnxSelection();
        const onnx = document.querySelector('input[name="ttsBackend"][value="onnx"]');
        const fastapi = document.querySelector('input[name="ttsBackend"][value="fastapi"]');
        onnx.checked = true;
        onnx.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(typeof resolveFirst).toBe('function');

        fastapi.checked = true;
        fastapi.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(completed).toEqual([]);
        resolveFirst();
        await flushAsync();

        expect(completed).toEqual(['onnx', 'fastapi']);
        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('fastapi');
    });

    test('pending MediaPipe autosave cannot overwrite a newer backend', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.storage.sync.set.mockClear();
        let releaseValidation;
        browser.storage.local.get.mockImplementation(() => new Promise(resolve => {
            releaseValidation = resolve;
        }));

        const mediapipe = document.querySelector('input[name="ttsBackend"][value="mediapipe"]');
        mediapipe.checked = true;
        document.getElementById('defaultSpeed').dispatchEvent(new Event('change'));
        await flushAsync();
        expect(typeof releaseValidation).toBe('function');

        const fastapi = document.querySelector('input[name="ttsBackend"][value="fastapi"]');
        fastapi.checked = true;
        fastapi.dispatchEvent(new Event('change'));
        releaseValidation({ 'mediapipeValidatedRevision:cpu': null });
        await flushAsync();

        const stored = browser.storage.sync.set.mock.calls;
        expect(stored.some(([value]) => value.ttsBackend === 'mediapipe')).toBe(false);
        expect(stored.some(([value]) => value.ttsBackend === 'fastapi')).toBe(true);
        expect(stored.some(([value]) => value.defaultSpeed !== undefined &&
            Object.hasOwn(value, 'ttsBackend'))).toBe(false);
    });

    test('failed MediaPipe retest does not block other settings from being saved', async () => {
        browser.storage.sync.get.mockImplementation(async defaults => ({
            ...defaults, ttsBackend: 'mediapipe', mediaPipeVariant: 'cpu',
            apiUrl: '', voice: 'af_sarah', mode: 'stream', theme: 'light',
        }));
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.storage.sync.set.mockClear();

        document.getElementById('defaultSpeed').value = '1.5';
        document.getElementById('defaultSpeed').dispatchEvent(new Event('change'));
        await flushAsync();

        const saved = browser.storage.sync.set.mock.calls.at(-1)[0];
        expect(saved).toEqual(expect.objectContaining({ defaultSpeed: '1.5' }));
        expect(saved).not.toHaveProperty('ttsBackend');
        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('mediapipe');
        expect(document.getElementById('status').textContent).toMatch(/MediaPipe was not activated/i);
    });

    test('invalid backend Save does not request a server permission or probe', async () => {
        browser.storage.sync.get.mockImplementation(async defaults => ({
            ...defaults, ttsBackend: 'unknown', apiUrl: '',
            voice: 'af_sarah', mode: 'stream', theme: 'light',
        }));
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        global.fetch.mockClear();
        browser.permissions.request.mockClear();
        document.getElementById('saveApiUrl').click();
        await flushAsync();

        expect(browser.permissions.request).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
        expect(document.getElementById('status').textContent).toMatch(/Choose a valid TTS backend/i);
    });

    test('malformed voices response is not labeled unreachable', async () => {
        global.fetch = jest.fn(async (url) => {
            if (String(url).includes('/test') || String(url).endsWith('test')) {
                return { ok: true, json: async () => ({ status: 'ok' }) };
            }
            return {
                ok: true,
                json: async () => ({ voices: [{ id: 'af_alloy', name: 'af_alloy' }] }),
            };
        });

        jest.resetModules();
        loadPopupDom({ injectCss: true });
        Object.assign(global, require('../api-client.js'));
        Object.assign(global, { KokoroLocalVoiceMixing: require('../local-voice-mixing.js') });
        Object.assign(global, { KokoroBackendDisclosure: require('../backend-disclosure.js') });
        loadPopupModule();
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        expect(document.getElementById('apiStatus').textContent).toMatch(/Connected/i);

        global.fetch = jest.fn(async (url) => {
            if (String(url).includes('test')) {
                return { ok: true, json: async () => ({ status: 'ok' }) };
            }
            return { ok: true, json: async () => ({ not_voices: true }) };
        });
        document.getElementById('saveApiUrl').click();
        await flushAsync();

        const text = document.getElementById('apiStatus').textContent;
        expect(text).toMatch(/unsupported|format/i);
        expect(text).not.toMatch(/Unable to reach/i);
        expect(document.getElementById('apiUrl').disabled).toBeFalsy();
        expect(document.getElementById('selectedVoices')).toBeTruthy();
    });

    test('recovery after failure refreshes voices without reopening', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        expect(document.getElementById('apiStatus').textContent).toMatch(/reach/i);

        global.fetch = jest.fn(async (url) => {
            if (String(url).includes('test')) {
                return { ok: true, json: async () => ({ status: 'ok' }) };
            }
            return {
                ok: true,
                json: async () => ({
                    voices: [
                        { id: 'af_alloy', name: 'af_alloy' },
                        { id: 'bm_george', name: 'bm_george' },
                    ],
                }),
            };
        });

        document.getElementById('retryApi').click();
        await flushAsync();

        expect(document.getElementById('apiStatus').textContent).toMatch(/Connected/i);

        const search = document.getElementById('voiceSearch');
        search.value = 'af_';
        search.dispatchEvent(new Event('input'));
        const dropdown = document.getElementById('voiceDropdown');
        expect(dropdown.textContent).toContain('af_alloy');
        expect(dropdown.textContent).not.toMatch(/reach/i);
    });

    test('the pause after paragraphs is off, and is saved with the other settings (#413)', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        const select = document.getElementById('structurePauses');
        expect(select.value).toBe('off');
        select.value = 'short';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync();
        expect(browser.storage.sync.set.mock.calls.at(-1)[0].structurePauses).toBe('short');
        expect(browser.storage.local.set.mock.calls.at(-1)[0].structurePauses).toBe('short');
    });

    test('server voices are listed by language, with their grades (#408, #409)', async () => {
        const answer = (voices) => jest.fn(async (url) => (String(url).endsWith('/audio/voices')
            ? { ok: true, json: async () => ({ voices }) } : { ok: false, status: 404 }));
        const list = (query) => {
            const search = document.getElementById('voiceSearch');
            search.value = query;
            search.dispatchEvent(new Event('input'));
            return [...document.getElementById('voiceDropdown').children].map((child) => child.textContent);
        };
        const retry = async () => {
            document.getElementById('retryApi').click();
            await flushAsync();
        };
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        global.fetch = answer(['ef_dora', 'af_sky', 'af_heart', 'custom']);
        await retry();
        expect(list('')).toEqual(['English (American)', 'af_heart', 'af_sky', 'Spanish', 'ef_dora', 'Other', 'custom']);
        expect(document.getElementById('voiceSortRow').hidden).toBe(true);

        global.fetch = answer([{ id: 'ef_dora' }, { id: 'af_heart', overall_grade: 'B', target_quality: 'A' },
            { id: 'af_sky', overall_grade: 'A-' }, { id: '<img src=x>' }]);
        await retry();
        expect(document.getElementById('voiceSortRow').hidden).toBe(false);
        const sort = document.getElementById('voiceSort');
        sort.value = 'quality';
        sort.dispatchEvent(new Event('change'));
        expect(browser.storage.local.set).toHaveBeenCalledWith({ voiceSort: 'quality' });
        expect(list('')).toEqual(['English (American)', 'af_skyA-', 'af_heartB', 'Spanish', 'ef_dora', 'Other', '<img src=x>']);
        const grades = [...document.querySelectorAll('.voice-grade')].map((badge) => badge.getAttribute('aria-label'));
        expect(grades).toEqual(['Quality A-', 'Quality B, recordings A']);

        // The language is searched too, and a name from the server is never HTML.
        expect(list('spanish')).toEqual(['Spanish', 'ef_dora']);
        const note = document.getElementById('voiceLanguageNote');
        expect(note.hidden).toBe(true);
        document.querySelector('#voiceDropdown .voice-option').click();
        expect(note.textContent).toMatch(/whole text as English/);
        list('<img');
        document.querySelector('#voiceDropdown .voice-option').click();
        expect(document.querySelector('#selectedVoices img')).toBeNull();
        expect(document.getElementById('selectedVoices').textContent).toContain('<img src=x>');
    });

    test('emoji and capitals have the defaults of the server, also with older settings (#410)', async () => {
        const checked = (id) => document.getElementById(id).checked;
        const saved = () => browser.storage.sync.set.mock.calls.at(-1)[0].normalizationOptions;
        document.dispatchEvent(new Event('DOMContentLoaded')); // settings without the two keys
        await flushAsync();
        expect([checked('norm_emoji'), checked('norm_caps')]).toEqual([false, true]);

        document.getElementById('norm_emoji').click();
        await flushAsync();
        expect(saved()).toMatchObject({ remove_emoji: true, caps_normalization: true });
        document.getElementById('norm_caps').click();
        await flushAsync();
        expect(saved()).toMatchObject({ remove_emoji: true, caps_normalization: false });
    });

    test('permission denial is not overwritten by a network refresh', async () => {
        browser.permissions.contains.mockResolvedValue(false);
        browser.permissions.request.mockResolvedValue(false);
        global.fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));

        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        document.getElementById('apiUrl').value = 'http://192.168.1.50:8880/v1/';
        document.getElementById('saveApiUrl').click();
        await flushAsync();

        const text = document.getElementById('apiStatus').textContent;
        expect(text).toMatch(/permission/i);
        expect(text).not.toMatch(/Unable to reach/i);
        expect(browser.storage.sync.set).toHaveBeenCalled();
    });

    test('denied permission → Retry keeps permission status (not network)', async () => {
        browser.permissions.contains.mockResolvedValue(false);
        browser.permissions.request.mockResolvedValue(false);
        global.fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));

        // Finish open restore first so it cannot overwrite the remote URL mid-test.
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        global.fetch.mockClear();

        document.getElementById('apiUrl').value = 'http://192.168.1.50:8880/v1/';
        await popup.refreshBackendStatus('http://192.168.1.50:8880/v1/');
        await flushAsync();
        expect(document.getElementById('apiStatus').textContent).toMatch(/permission/i);
        expect(global.fetch).not.toHaveBeenCalled();

        // Retry click starts permissions.request synchronously, then refreshes.
        global.fetch.mockClear();
        browser.permissions.request.mockClear();
        document.getElementById('retryApi').click();
        await flushAsync();

        expect(document.getElementById('apiStatus').textContent).toMatch(/permission/i);
        expect(document.getElementById('apiStatus').textContent).not.toMatch(/Unable to reach/i);
        expect(browser.permissions.request).toHaveBeenCalled();
        // Still denied — must not fall through to fetch/network labeling
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test('Save starts permissions.request before awaiting storage (Firefox gesture)', async () => {
        const order = [];
        browser.permissions.contains.mockResolvedValue(false);
        browser.permissions.request.mockImplementation(() => {
            order.push('request');
            return Promise.resolve(false);
        });
        browser.storage.sync.set.mockImplementation(async () => {
            order.push('storage');
        });
        browser.storage.local.set.mockImplementation(async () => {});
        global.fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));

        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        order.length = 0;
        browser.permissions.request.mockClear();
        browser.storage.sync.set.mockClear();
        global.fetch.mockClear();

        document.getElementById('apiUrl').value = 'http://192.168.1.50:8880/v1/';
        document.getElementById('saveApiUrl').click();
        await flushAsync();

        expect(browser.permissions.request).toHaveBeenCalled();
        expect(order.indexOf('request')).toBeGreaterThanOrEqual(0);
        expect(order.indexOf('storage')).toBeGreaterThanOrEqual(0);
        expect(order.indexOf('request')).toBeLessThan(order.indexOf('storage'));
        expect(document.getElementById('apiStatus').textContent).toMatch(/permission/i);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test.each([
        ['https://localhost:8443/v1/', ['https://localhost:8443/*']],
        ['https://127.0.0.1:8443/v1/', ['https://127.0.0.1:8443/*']],
        ['http://localhost:8880/v1/', null],
        ['http://127.0.0.1:8880/v1/', null],
    ])('Save of %s requests only origins the manifest does not grant (#266)', async (url, origins) => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.permissions.request.mockClear();
        document.getElementById('apiUrl').value = url;
        document.getElementById('saveApiUrl').click();
        await flushAsync();
        if (origins) expect(browser.permissions.request).toHaveBeenCalledWith({ origins });
        else expect(browser.permissions.request).not.toHaveBeenCalled();
    });

    // Firefox accepts a match pattern with a port, but it never matches.
    test.each([
        ['https://localhost:8443/v1/', 'https://localhost/*'],
        ['http://192.168.1.5:8880/v1/', 'http://192.168.1.5/*'],
        ['https://[::1]:8443/v1/', 'https://[::1]/*'],
    ])('Save of %s in Firefox requests a pattern without the port (#266)', async (url, origin) => {
        browser.runtime.getURL = jest.fn(() => 'moz-extension://test/');
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        browser.permissions.request.mockClear();
        browser.permissions.contains.mockClear();
        document.getElementById('apiUrl').value = url;
        document.getElementById('saveApiUrl').click();
        await flushAsync();
        expect(browser.permissions.request).toHaveBeenCalledWith({ origins: [origin] });
        for (const [asked] of browser.permissions.contains.mock.calls) {
            expect(asked).toEqual({ origins: [origin] });
        }
    });

    /** Open the popup with `stored`, type `typed` without saving, select FastAPI. */
    async function switchToFastApiWithTypedUrl(stored, typed) {
        global.fetch = jest.fn(async (url) => ({
            ok: true, status: 200,
            json: async () => (String(url).includes('voices')
                ? { voices: ['af_alloy'] } : { status: 'healthy' }),
        }));
        browser.storage.sync.get.mockImplementation(async defaults => ({
            ...defaults, ttsBackend: 'fastapi', apiUrl: stored,
        }));
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        global.fetch.mockClear();
        document.getElementById('apiUrl').value = typed;
        const radio = document.querySelector('input[name="ttsBackend"][value="fastapi"]');
        radio.checked = true;
        radio.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync();
        return global.fetch.mock.calls.map(([url]) => String(url));
    }

    test('switching to FastAPI with a slashless URL loads its voices (#275)', async () => {
        const requests = await switchToFastApiWithTypedUrl(
            'http://localhost:8880/v1/', 'http://localhost:8880/v1');
        expect(requests).toContain('http://localhost:8880/v1/audio/voices');
        expect(document.getElementById('apiStatus').textContent).toMatch(/Connected/i);
    });

    test('switching to FastAPI does not report an unsaved URL as connected (#263)', async () => {
        const typed = 'http://127.0.0.1:8881/v1/';
        const requests = await switchToFastApiWithTypedUrl('http://127.0.0.1:8880/v1/', typed);
        expect(requests.filter(url => url.includes('8881'))).toEqual([]);
        expect(document.getElementById('apiUrl').value).toBe(typed);
        expect(document.getElementById('apiStatus').textContent).not.toMatch(/Connected/i);
        expect(document.getElementById('retryApi').style.display).not.toBe('none');
    });

    test('rejected permissions.request maps to permission (not network)', async () => {
        browser.permissions.contains.mockResolvedValue(false);
        browser.permissions.request.mockImplementation(() => Promise.reject(new Error('user gesture required')));
        global.fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));

        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        global.fetch.mockClear();

        document.getElementById('apiUrl').value = 'http://10.0.0.9:8880/v1/';
        document.getElementById('retryApi').style.display = 'inline-block';
        document.getElementById('retryApi').click();
        await flushAsync();

        expect(document.getElementById('apiStatus').textContent).toMatch(/permission/i);
        expect(document.getElementById('apiStatus').textContent).not.toMatch(/Unable to reach/i);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test('denied permission → reopen shows permission (not network)', async () => {
        browser.storage.sync.get.mockImplementation(async (defaults) => ({
            ...defaults,
            apiUrl: 'http://192.168.1.77:8880/v1/',
            voice: 'af_sarah',
            mode: 'stream',
            theme: 'light',
        }));
        browser.permissions.contains.mockResolvedValue(false);
        global.fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));

        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        expect(document.getElementById('apiUrl').value).toContain('192.168.1.77');
        expect(document.getElementById('apiStatus').textContent).toMatch(/permission/i);
        expect(document.getElementById('apiStatus').textContent).not.toMatch(/Unable to reach/i);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(browser.permissions.request).not.toHaveBeenCalled();
    });

    test('stale refresh cannot overwrite a newer URL result', async () => {
        let resolveStale;
        const stalePromise = new Promise((resolve) => {
            resolveStale = resolve;
        });

        global.fetch = jest.fn((url) => {
            const u = String(url);
            if (u.includes('127.0.0.1')) {
                return stalePromise.then(() => {
                    if (u.includes('test')) {
                        return { ok: true, json: async () => ({ status: 'ok' }) };
                    }
                    return {
                        ok: true,
                        json: async () => ({ voices: [{ id: 'af_stale', name: 'af_stale' }] }),
                    };
                });
            }
            // New URL responds immediately
            if (u.includes('test') || u.includes('/health')) {
                return Promise.resolve({ ok: true, json: async () => ({ status: 'ok' }) });
            }
            return Promise.resolve({
                ok: true,
                json: async () => ({ voices: [{ id: 'af_fresh', name: 'af_fresh' }] }),
            });
        });

        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        // Open refresh still waiting on stale host
        expect(document.getElementById('apiStatus').textContent).toMatch(/Checking/i);

        document.getElementById('apiUrl').value = 'http://10.0.0.2:8880/v1/';
        document.getElementById('saveApiUrl').click();
        await flushAsync();

        expect(document.getElementById('apiStatus').textContent).toMatch(/Connected/i);
        expect(popup.getAvailableVoices()).toContain('af_fresh');

        // Late stale responses must not win
        resolveStale();
        await flushAsync();
        expect(popup.getAvailableVoices()).toContain('af_fresh');
        expect(popup.getAvailableVoices()).not.toContain('af_stale');
        expect(document.getElementById('apiStatus').textContent).toMatch(/Connected/i);
    });

    test('/test HTTP failure with successful voices still shows connected', async () => {
        global.fetch = jest.fn(async (url) => {
            const u = String(url);
            if (u.includes('/test')) {
                return { ok: false, status: 404 };
            }
            if (u.includes('/health')) {
                return { ok: false, status: 404 };
            }
            return {
                ok: true,
                json: async () => ({ voices: [{ id: 'af_alloy', name: 'af_alloy' }] }),
            };
        });

        jest.resetModules();
        loadPopupDom({ injectCss: true });
        Object.assign(global, require('../api-client.js'));
        Object.assign(global, { KokoroLocalVoiceMixing: require('../local-voice-mixing.js') });
        Object.assign(global, { KokoroBackendDisclosure: require('../backend-disclosure.js') });
        loadPopupModule();
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        const text = document.getElementById('apiStatus').textContent;
        expect(text).toMatch(/Connected/i);
        expect(text).not.toMatch(/HTTP/i);

        const search = document.getElementById('voiceSearch');
        search.value = 'af_';
        search.dispatchEvent(new Event('input'));
        expect(document.getElementById('voiceDropdown').textContent).toContain('af_alloy');
    });

    test('editing URL during refresh clears stuck Checking and shows Retry', async () => {
        const resolvers = [];
        global.fetch = jest.fn(() => new Promise((resolve) => {
            resolvers.push(resolve);
        }));

        document.getElementById('apiUrl').value = 'http://127.0.0.1:8880/v1/';
        const pending = popup.refreshBackendStatus('http://127.0.0.1:8880/v1/', {
            timeoutMs: 10000,
        });
        await flushAsync();
        expect(document.getElementById('apiStatus').textContent).toMatch(/Checking/i);
        expect(document.getElementById('retryApi').style.display).toBe('none');
        expect(resolvers.length).toBeGreaterThanOrEqual(1);

        // Edit URL without Save — no new refresh starts
        document.getElementById('apiUrl').value = 'http://10.0.0.9:8880/v1/';

        // Complete /test; refresh should discard and clear Checking (not apply voices)
        resolvers[0]({
            ok: true,
            json: async () => ({ status: 'ok' }),
        });
        await pending;
        await flushAsync();

        expect(document.getElementById('apiStatus').textContent).not.toMatch(/Checking/i);
        expect(document.getElementById('retryApi').style.display).not.toBe('none');
        expect(popup.getAvailableVoices()).toEqual([]);
    });

    test('never-resolving fetch ends Checking via timeout', async () => {
        jest.useFakeTimers();
        global.fetch = jest.fn(() => new Promise(() => {}));
        // Match input URL so stillCurrent() stays true during the probe
        document.getElementById('apiUrl').value = 'http://127.0.0.1:8880/v1/';

        const pending = popup.refreshBackendStatus('http://127.0.0.1:8880/v1/', {
            timeoutMs: 30,
        });
        expect(document.getElementById('apiStatus').textContent).toMatch(/Checking/i);

        // probe: /test timeout + /health timeout, then voices timeout
        await jest.advanceTimersByTimeAsync(30);
        await jest.advanceTimersByTimeAsync(30);
        await jest.advanceTimersByTimeAsync(30);
        await pending;

        expect(document.getElementById('apiStatus').textContent).not.toMatch(/Checking/i);
        expect(document.getElementById('apiStatus').textContent).toMatch(/reach|Unable/i);
        expect(document.getElementById('retryApi').style.display).not.toBe('none');
        jest.useRealTimers();
    });

    test('popup surfaces Test TTS backends CTA and three backend cards (#58)', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        const cta = document.getElementById('openBenchmarkBtn');
        expect(cta.textContent).toBe('Test TTS backends');
        expect(document.getElementById('openBenchmarkHint').textContent).toMatch(/Use this backend/i);
        expect(document.querySelectorAll('.backend-card')).toHaveLength(3);
        expect(document.getElementById('backendExplanation').textContent)
            .toMatch(/default|configured API URL/i);

        allowMediaPipeSelection();
        const mediapipe = document.querySelector('input[name="ttsBackend"][value="mediapipe"]');
        mediapipe.checked = true;
        mediapipe.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(document.getElementById('backendExplanation').textContent)
            .toMatch(/never goes to the Kokoro server/i);
        expect(document.getElementById('backendExplanation').textContent)
            .toMatch(/slower than real-time|GPU is not offered/i);
    });

    test('popup migrates legacy localVoice when mediaPipeVoice is unset (#59)', async () => {
        allowMediaPipeSelection();
        browser.storage.sync.get.mockImplementation(async (defaults) => {
            const merged = {
                ...defaults,
                apiUrl: 'http://127.0.0.1:8880/v1/',
                ttsBackend: 'mediapipe',
                mediaPipeVariant: 'cpu',
                voice: 'af_sarah(5)+af_nicole(3)+af_sky(2)',
                localVoice: 'af_bella',
                mode: 'stream',
                theme: 'light',
            };
            delete merged.mediaPipeVoice;
            return merged;
        });

        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        expect(document.getElementById('mediaPipeVoice').value).toBe('af_bella');
        const getArg = browser.storage.sync.get.mock.calls[0][0];
        // Must be requested, but its default must not mask localVoice.
        expect(getArg.mediaPipeVoice).toBe('');
    });

    test('local-voice containers honor [hidden] under author display:flex (#59)', async () => {
        allowMediaPipeSelection();
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        const mediaPipeBox = document.getElementById('mediaPipeVoiceContainer');
        const onnxBox = document.getElementById('onnxVoiceContainer');
        expect(mediaPipeBox.classList.contains('local-voice-container')).toBe(true);
        expect(onnxBox.classList.contains('local-voice-container')).toBe(true);

        // FastAPI: both local containers must be display:none despite display:flex.
        expect(mediaPipeBox.hidden).toBe(true);
        expect(onnxBox.hidden).toBe(true);
        expect(getComputedStyle(mediaPipeBox).display).toBe('none');
        expect(getComputedStyle(onnxBox).display).toBe('none');

        popup.syncVoiceUiForBackend('mediapipe');
        expect(mediaPipeBox.hidden).toBe(false);
        expect(onnxBox.hidden).toBe(true);
        expect(getComputedStyle(mediaPipeBox).display).toBe('flex');
        expect(getComputedStyle(onnxBox).display).toBe('none');

        popup.syncVoiceUiForBackend('onnx');
        expect(mediaPipeBox.hidden).toBe(true);
        expect(onnxBox.hidden).toBe(false);
        expect(getComputedStyle(mediaPipeBox).display).toBe('none');
        expect(getComputedStyle(onnxBox).display).toBe('flex');

        popup.syncVoiceUiForBackend('fastapi');
        expect(mediaPipeBox.hidden).toBe(true);
        expect(onnxBox.hidden).toBe(true);
        expect(getComputedStyle(mediaPipeBox).display).toBe('none');
        expect(getComputedStyle(onnxBox).display).toBe('none');
    });

    test('ONNX save pins onnxVoiceAsset and leaves FastAPI mix untouched (#59)', async () => {
        allowOnnxSelection();
        browser.storage.sync.get.mockImplementation(async (defaults) => ({
            ...defaults,
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'onnx',
            voice: 'af_sarah(5)+af_nicole(3)+af_sky(2)',
            mediaPipeVoice: 'af_bella',
            onnxVoiceAsset: 'voices/af.bin',
            mode: 'stream',
            theme: 'light',
        }));

        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        expect(document.getElementById('voiceMixerContainer').hidden).toBe(true);
        expect(document.getElementById('mediaPipeVoiceContainer').hidden).toBe(true);
        expect(document.getElementById('onnxVoiceContainer').hidden).toBe(false);
        expect(document.getElementById('onnxVoiceAsset').disabled).toBe(false);
        expect(document.getElementById('onnxVoiceAsset').tagName).toBe('SELECT');
        expect(document.getElementById('onnxVoiceAsset').value).toBe('voices/af.bin');
        expect(document.getElementById('localVoiceNote').textContent).toMatch(/af\.bin/i);
        expect(document.getElementById('localVoiceNote').textContent).toMatch(/af_bella/i);

        browser.storage.sync.set.mockClear();
        await popup.saveOptions(false);

        const writes = browser.storage.sync.set.mock.calls.map(([payload]) => payload);
        expect(writes.some((payload) => payload.onnxVoiceAsset === 'voices/af.bin')).toBe(true);
        expect(writes.every((payload) => !Object.hasOwn(payload, 'voice'))).toBe(true);
        expect(writes.every((payload) => !Object.hasOwn(payload, 'mediaPipeVoice'))).toBe(true);
        expect(writes.every((payload) => !Object.hasOwn(payload, 'localVoice'))).toBe(true);
    });

    test('refuses to save uninstalled optional ONNX voice and reverts the select', async () => {
        allowOnnxSelection({ voiceReady: false });
        browser.storage.sync.get.mockImplementation(async (defaults) => ({
            ...defaults,
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'onnx',
            voice: 'af_sarah(5)+af_nicole(3)+af_sky(2)',
            onnxVoiceAsset: 'voices/af.bin',
            mode: 'stream',
            theme: 'light',
        }));

        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        document.getElementById('onnxVoiceAsset').value = 'voices/af_bella.bin';
        browser.storage.sync.set.mockClear();
        const result = await popup.saveOptions(false);

        expect(result.backendUnavailable).toBe(true);
        expect(document.getElementById('onnxVoiceAsset').value).toBe('voices/af.bin');
        const writes = browser.storage.sync.set.mock.calls.map(([payload]) => payload);
        expect(writes.every((payload) => !Object.hasOwn(payload, 'onnxVoiceAsset') ||
            payload.onnxVoiceAsset !== 'voices/af_bella.bin')).toBe(true);
        expect(document.getElementById('status').textContent).toMatch(/not installed/i);
    });

    test('MediaPipe save writes mediaPipeVoice only and keeps FastAPI mix (#59)', async () => {
        await loadMediaPipePopupWithVoice('af_heart');

        expect(document.getElementById('voiceMixerContainer').hidden).toBe(true);
        expect(document.getElementById('mediaPipeVoiceContainer').hidden).toBe(false);
        expect(document.getElementById('onnxVoiceContainer').hidden).toBe(true);
        const mediaPipeSelect = document.getElementById('mediaPipeVoice');
        expect(mediaPipeSelect.disabled).toBe(false);
        expect(mediaPipeSelect.tagName).toBe('SELECT');
        expect(mediaPipeSelect.querySelectorAll('option').length).toBeGreaterThanOrEqual(54);
        expect(mediaPipeSelect.value).toBe('af_heart');

        mediaPipeSelect.value = 'af_bella';
        mediaPipeSelect.dispatchEvent(new Event('change'));
        await flushAsync();
        browser.storage.sync.set.mockClear();
        await popup.saveOptions(false);

        const writes = browser.storage.sync.set.mock.calls.map(([payload]) => payload);
        expect(writes.some((payload) => payload.mediaPipeVoice === 'af_bella')).toBe(true);
        expect(writes.every((payload) => !Object.hasOwn(payload, 'voice'))).toBe(true);
        expect(writes.every((payload) => !Object.hasOwn(payload, 'onnxVoiceAsset'))).toBe(true);
    });

    test('MediaPipe curated select + advanced custom ID (#194 item 6)', async () => {
        await loadMediaPipePopupWithVoice('xx_custom');

        const mediaPipeSelect = document.getElementById('mediaPipeVoice');
        const customInput = document.getElementById('mediaPipeVoiceCustom');
        const advanced = document.querySelector('.media-pipe-voice-advanced');
        expect(mediaPipeSelect.tagName).toBe('SELECT');
        expect(mediaPipeSelect.value).toBe('xx_custom');
        expect(mediaPipeSelect.querySelector('optgroup[label="Custom"]')).toBeTruthy();
        expect(customInput.value).toBe('xx_custom');
        expect(advanced.open).toBe(true);

        mediaPipeSelect.value = 'am_adam';
        mediaPipeSelect.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(mediaPipeSelect.value).toBe('am_adam');
        expect(customInput.value).toBe('');

        customInput.value = 'ef_dora';
        customInput.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(mediaPipeSelect.value).toBe('ef_dora');

        browser.storage.sync.set.mockClear();
        await popup.saveOptions(false);
        const writes = browser.storage.sync.set.mock.calls.map(([payload]) => payload);
        expect(writes.some((payload) => payload.mediaPipeVoice === 'ef_dora')).toBe(true);
    });

    test('MediaPipe custom voice draft survives quiet autosave (#194 item 6)', async () => {
        await loadMediaPipePopupWithVoice('af_heart');

        const customInput = document.getElementById('mediaPipeVoiceCustom');
        customInput.value = 'xx_';
        customInput.dispatchEvent(new Event('input'));
        await popup.saveOptions(false);

        expect(customInput.value).toBe('xx_');
        expect(document.getElementById('mediaPipeVoice').value).toBe('af_heart');
    });

    test('MediaPipe incomplete custom draft on blur keeps baseline (#194 item 6)', async () => {
        await loadMediaPipePopupWithVoice('af_sarah');

        const customInput = document.getElementById('mediaPipeVoiceCustom');
        const mediaPipeSelect = document.getElementById('mediaPipeVoice');
        customInput.value = 'xx_';
        customInput.dispatchEvent(new Event('input'));
        expect(mediaPipeSelect.value).toBe('af_sarah');

        browser.storage.sync.set.mockClear();
        customInput.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(mediaPipeSelect.value).toBe('af_sarah');
        const writes = browser.storage.sync.set.mock.calls.map(([payload]) => payload);
        expect(writes.some((payload) => payload.mediaPipeVoice === 'af_sarah')).toBe(true);
        expect(writes.every((payload) => !Object.hasOwn(payload, 'mediaPipeVoice') ||
            payload.mediaPipeVoice === 'af_sarah')).toBe(true);
    });

    test('MediaPipe discarded custom draft restores baseline voice', async () => {
        await loadMediaPipePopupWithVoice('af_sarah');

        const customInput = document.getElementById('mediaPipeVoiceCustom');
        const mediaPipeSelect = document.getElementById('mediaPipeVoice');
        expect(mediaPipeSelect.value).toBe('af_sarah');
        expect(customInput.value).toBe('');

        customInput.value = 'af_bella';
        customInput.dispatchEvent(new Event('input'));
        expect(mediaPipeSelect.value).toBe('af_bella');

        customInput.value = '';
        customInput.dispatchEvent(new Event('input'));
        expect(mediaPipeSelect.value).toBe('af_sarah');

        browser.storage.sync.set.mockClear();
        await popup.saveOptions(false);
        const writes = browser.storage.sync.set.mock.calls.map(([payload]) => payload);
        expect(writes.some((payload) => payload.mediaPipeVoice === 'af_sarah')).toBe(true);
        expect(writes.every((payload) => payload.mediaPipeVoice !== 'af_bella' &&
            (!Object.hasOwn(payload, 'mediaPipeVoice') || payload.mediaPipeVoice === 'af_sarah'))).toBe(true);
    });

    test('MediaPipe custom typing keeps longer IDs whose prefixes are catalogued', async () => {
        await loadMediaPipePopupWithVoice('af_heart');

        const customInput = document.getElementById('mediaPipeVoiceCustom');
        const mediaPipeSelect = document.getElementById('mediaPipeVoice');
        let draft = '';
        for (const ch of 'zm_yunxia') {
            draft += ch;
            customInput.value = draft;
            customInput.dispatchEvent(new Event('input'));
        }
        expect(customInput.value).toBe('zm_yunxia');
        expect(mediaPipeSelect.value).toBe('zm_yunxia');

        browser.storage.sync.set.mockClear();
        customInput.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(mediaPipeSelect.value).toBe('zm_yunxia');
        const writes = browser.storage.sync.set.mock.calls.map(([payload]) => payload);
        expect(writes.some((payload) => payload.mediaPipeVoice === 'zm_yunxia')).toBe(true);
    });

    test('hides FastAPI-only chrome for local backends (#194 item 1)', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        const server = document.getElementById('serverSettings');
        const mode = document.getElementById('playbackModeSection');
        expect(server.hidden).toBe(false);
        expect(mode.hidden).toBe(false);

        popup.syncVoiceUiForBackend('mediapipe');
        expect(server.hidden).toBe(true);
        expect(mode.hidden).toBe(true);
        expect(document.getElementById('localSetupBanner').hidden).toBe(false);
        expect(document.getElementById('localSetupMessage').textContent).toMatch(/MediaPipe/);
        expect(document.getElementById('localSetupOpenTest').hidden).toBe(false);

        popup.syncVoiceUiForBackend('onnx');
        expect(server.hidden).toBe(true);
        expect(mode.hidden).toBe(true);
        expect(document.getElementById('localSetupMessage').textContent).toMatch(/ONNX/);

        popup.syncVoiceUiForBackend('fastapi');
        expect(server.hidden).toBe(false);
        expect(mode.hidden).toBe(false);
        expect(document.getElementById('localSetupBanner').hidden).toBe(true);
    });

    test('failed local switch keeps a setup banner with Test TTS CTA (#194 item 3)', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        const radio = document.querySelector('input[name="ttsBackend"][value="mediapipe"]');
        radio.checked = true;
        radio.dispatchEvent(new Event('change'));
        await flushAsync();

        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('fastapi');
        const banner = document.getElementById('localSetupBanner');
        expect(banner.hidden).toBe(false);
        expect(banner.classList.contains('setup-banner-error')).toBe(true);
        expect(document.getElementById('localSetupMessage').textContent).toMatch(/not ready|Test TTS/i);
        expect(document.getElementById('serverSettings').hidden).toBe(false);

        browser.tabs.create.mockClear();
        document.getElementById('localSetupOpenTest').click();
        expect(browser.tabs.create).toHaveBeenCalledWith({ url: 'benchmark.html' });
    });

    test('sticky failure stays visible after reverting to another local backend', async () => {
        // MediaPipe already active; a failed ONNX switch must not replace the
        // sticky error with the ok “MediaPipe is active” banner.
        const text = await failOnnxSwitchFromSavedMediaPipe({ modelReady: true });
        const banner = document.getElementById('localSetupBanner');
        expect(banner.hidden).toBe(false);
        expect(banner.classList.contains('setup-banner-error')).toBe(true);
        expect(text).toMatch(/ONNX.*not ready/i);
        expect(document.getElementById('serverSettings').hidden).toBe(true);
    });

    test('failed local→local switch keeps sticky and restored setup warning', async () => {
        // MediaPipe missing models → soft probe warning; failed ONNX keeps both.
        const text = await failOnnxSwitchFromSavedMediaPipe({ modelReady: false });
        expect(popup.getLocalActiveSetupIssue()).toMatch(/MediaPipe needs setup/);
        expect(text).toMatch(/ONNX.*not ready/i);
        expect(text).toMatch(/MediaPipe needs setup/);
        expect(document.getElementById('localSetupBanner').classList.contains('setup-banner-error'))
            .toBe(true);
    });

    test('saved local backend with missing models shows setup warning without reverting (#194 item 3)', async () => {
        // Approved revision remains, but cache reports the model removed.
        allowMediaPipeSelection({ modelReady: false });
        browser.storage.sync.get.mockImplementation(async (defaults) => ({
            ...defaults,
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'mediapipe',
            mediaPipeVariant: 'cpu',
            mode: 'stream',
            theme: 'light',
        }));

        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('mediapipe');
        expect(document.getElementById('serverSettings').hidden).toBe(true);
        const banner = document.getElementById('localSetupBanner');
        expect(banner.hidden).toBe(false);
        expect(banner.classList.contains('setup-banner-error')).toBe(true);
        expect(document.getElementById('localSetupMessage').textContent)
            .toMatch(/no longer installed|needs setup/i);
        expect(popup.getLocalActiveSetupIssue()).toMatch(/MediaPipe/);
    });

    test('late local setup probe does not hide FastAPI chrome after a switch', async () => {
        allowMediaPipeSelection({ modelReady: false });
        let releaseStatus;
        const blocked = new Promise((resolve) => { releaseStatus = resolve; });
        const { ModelDataStore } = require('../model-data-store.js');
        ModelDataStore.prototype.status.mockImplementation(async () => {
            await blocked;
            return { ready: false };
        });

        browser.storage.sync.get.mockImplementation(async (defaults) => ({
            ...defaults,
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'mediapipe',
            mediaPipeVariant: 'cpu',
            mode: 'stream',
            theme: 'light',
        }));

        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();

        // Switch to FastAPI while the startup probe is still awaiting cache status.
        const fastapi = document.querySelector('input[name="ttsBackend"][value="fastapi"]');
        fastapi.checked = true;
        fastapi.dispatchEvent(new Event('change'));
        await flushAsync();
        expect(document.getElementById('serverSettings').hidden).toBe(false);

        releaseStatus();
        await flushAsync();
        expect(document.querySelector('input[name="ttsBackend"]:checked').value).toBe('fastapi');
        expect(document.getElementById('serverSettings').hidden).toBe(false);
        expect(document.getElementById('playbackModeSection').hidden).toBe(false);
    });

    test('highlighting each word is off, and is saved with the other settings (#415)', async () => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushAsync();
        const box = document.getElementById('highlightWords');
        expect(box.checked).toBe(false);
        box.click();
        await flushAsync();
        expect(browser.storage.sync.set.mock.calls.at(-1)[0].highlightWords).toBe(true);
        expect(browser.storage.local.set.mock.calls.at(-1)[0].highlightWords).toBe(true);
    });
});
