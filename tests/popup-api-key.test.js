/**
 * @jest-environment jsdom
 *
 * The popup API key field: restore, save with the URL, and probe with Bearer auth.
 */
const {
    loadPopupDom, createPopupModuleLoader, installDefaultPopupGlobals,
} = require('./popup-test-harness.js');

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r)); };
const byId = (id) => document.getElementById(id);

describe('popup API key', () => {
    let popup;
    let harness;
    let sync;

    async function openPopup(stored = {}) {
        jest.resetModules();
        loadPopupDom();
        installDefaultPopupGlobals();
        sync = {
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'fastapi',
            voice: 'af_sarah',
            ...stored,
        };
        const read = (area) => async (defaults) => ({
            ...defaults,
            ...Object.fromEntries(Object.entries(area).filter(([key]) => key in defaults)),
        });
        browser.storage.sync.get = jest.fn(read(sync));
        browser.storage.sync.set = jest.fn(async (values) => { Object.assign(sync, values); });
        browser.storage.local.get = jest.fn(read({}));
        global.caches = {};
        global.TransformStream = class {};
        global.Response = class {};
        harness?.detachDocumentListeners();
        harness = createPopupModuleLoader();
        popup = harness.loadPopupModule();
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flush();
    }

    afterEach(() => harness.detachDocumentListeners());

    test('a stored key is shown in the field', async () => {
        await openPopup({ apiKey: 'kok-1' });
        expect(byId('apiKey').value).toBe('kok-1');
    });

    test('Save commits the trimmed key together with the URL', async () => {
        await openPopup();
        byId('apiUrl').value = 'https://kokoro.example:8880/v1';
        byId('apiKey').value = '  kok-2  ';
        const result = await popup.saveOptions(false, { commitApiUrl: true });
        expect(result.ok).toBe(true);
        expect(sync).toMatchObject({
            apiUrl: 'https://kokoro.example:8880/v1/',
            apiKey: 'kok-2',
        });
        expect(byId('apiKey').value).toBe('kok-2');
    });

    describe('apiKeyUrlProblem (key over plain HTTP)', () => {
        test('non-loopback HTTP with a key is a problem', () => {
            expect(popup.apiKeyUrlProblem('http://kokoro.example:8880/v1/', 'k'))
                .toMatch(/HTTPS/i);
        });

        test('HTTPS, loopback HTTP, empty key, and bad URLs are fine', () => {
            expect(popup.apiKeyUrlProblem('https://kokoro.example/v1/', 'k')).toBeNull();
            expect(popup.apiKeyUrlProblem('http://127.0.0.1:8880/v1/', 'k')).toBeNull();
            expect(popup.apiKeyUrlProblem('http://localhost:8880/v1/', 'k')).toBeNull();
            expect(popup.apiKeyUrlProblem('http://kokoro.example/v1/', '')).toBeNull();
            expect(popup.apiKeyUrlProblem('not a url', 'k')).toBeNull();
        });
    });

    test('Save refuses a key on a plain-HTTP non-local URL and stores nothing', async () => {
        await openPopup();
        byId('apiUrl').value = 'http://kokoro.example:8880/v1/';
        byId('apiKey').value = 'kok-2';
        browser.storage.sync.set.mockClear();
        const result = await popup.saveOptions(false, { commitApiUrl: true });
        expect(result.ok).toBe(false);
        expect(result.apiKeyUrlProblem).toMatch(/HTTPS/i);
        expect(browser.storage.sync.set).not.toHaveBeenCalled();
        expect(byId('status').textContent).toMatch(/HTTPS/i);
    });

    test('Save allows a key on loopback HTTP', async () => {
        await openPopup();
        byId('apiUrl').value = 'http://127.0.0.1:8880/v1/';
        byId('apiKey').value = 'kok-2';
        const result = await popup.saveOptions(false, { commitApiUrl: true });
        expect(result.ok).toBe(true);
        expect(sync.apiKey).toBe('kok-2');
    });

    test('Retry refuses a key on a plain-HTTP non-local URL', async () => {
        await openPopup();
        byId('apiUrl').value = 'http://kokoro.example:8880/v1/';
        byId('apiKey').value = 'kok-2';
        browser.storage.sync.set.mockClear();
        byId('retryApi').click();
        await flush();
        expect(browser.storage.sync.set).not.toHaveBeenCalled();
        expect(byId('status').textContent).toMatch(/HTTPS/i);
    });

    test('the connection probe authenticates with the stored key', async () => {
        await openPopup({ apiKey: 'kok-1' });
        global.fetch = jest.fn(async () => ({
            ok: true, status: 200,
            json: async () => ({ status: 'ok', voices: ['af_alloy'] }),
            headers: { get: () => 'application/json' },
        }));
        await popup.refreshBackendStatus('http://127.0.0.1:8880/v1/');
        expect(global.fetch.mock.calls.length).toBeGreaterThan(0);
        for (const [, options] of global.fetch.mock.calls) {
            expect(options.headers).toMatchObject({ Authorization: 'Bearer kok-1' });
        }
    });

    test('no stored key means no Authorization header', async () => {
        await openPopup();
        global.fetch = jest.fn(async () => ({
            ok: true, status: 200,
            json: async () => ({ status: 'ok', voices: ['af_alloy'] }),
            headers: { get: () => 'application/json' },
        }));
        await popup.refreshBackendStatus('http://127.0.0.1:8880/v1/');
        expect(global.fetch.mock.calls.length).toBeGreaterThan(0);
        for (const [, options] of global.fetch.mock.calls) {
            expect(options.headers.Authorization).toBeUndefined();
        }
    });
});