/**
 * @jest-environment jsdom
 *
 * Voice presets and the popup side of the voice preview (#206).
 */
const {
    loadPopupDom, createPopupModuleLoader, installDefaultPopupGlobals,
} = require('./popup-test-harness.js');

const mockInstalled = new Set();
jest.mock('../model-data-store.js', () => ({
    ModelDataStore: class {
        async status(manifest) { return { ready: mockInstalled.has(manifest.variant) }; }
    },
}));

const mockExport = jest.fn();
const mockManagers = [];
jest.mock('../audio-manager.js', () => ({
    AudioManager: class {
        constructor() { mockManagers.push(this); }
        exportAudioForText(...args) { return mockExport(...args); }
    },
}));

const BLEND = 'af_sarah(0.55)+af_nicole(0.30000000000000004)+af_sky(0.15)';
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r)); };
const byId = (id) => document.getElementById(id);
const backend = () => document.querySelector('input[name="ttsBackend"]:checked').value;
const status = () => byId('voicePresetStatus').textContent;
const presetButton = (text) => document.querySelector(`[aria-label="${text}"]`);

describe('popup voice presets (#206)', () => {
    let popup;
    let harness;
    let sync;
    let local;
    let audios;

    async function openPopup(stored = {}) {
        jest.resetModules();
        loadPopupDom();
        installDefaultPopupGlobals();
        sync = { apiUrl: 'http://127.0.0.1:8880/v1/', ttsBackend: 'fastapi', voice: BLEND, ...stored };
        const read = (area) => async (defaults) => ({
            ...defaults,
            ...Object.fromEntries(Object.entries(area).filter(([key]) => key in defaults)),
        });
        browser.storage.sync.get = jest.fn(read(sync));
        browser.storage.sync.set = jest.fn(async (values) => { Object.assign(sync, values); });
        browser.storage.local.get = jest.fn(read(local));
        global.caches = {};
        global.TransformStream = class {};
        global.Response = class {};
        audios = [];
        global.Audio = function (url) {
            const audio = Object.assign(new EventTarget(), {
                url, play: jest.fn(async () => {}), pause: jest.fn(),
            });
            audios.push(audio);
            return audio;
        };
        harness?.detachDocumentListeners();
        harness = createPopupModuleLoader();
        popup = harness.loadPopupModule();
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flush();
    }

    function offerServerVoices(voices) {
        global.fetch = jest.fn(async () => ({
            ok: true, status: 200, json: async () => ({ voices }),
            text: async () => JSON.stringify({ voices }), headers: { get: () => 'application/json' },
        }));
        return popup.refreshBackendStatus('http://127.0.0.1:8880/v1/');
    }

    async function save(name) {
        byId('voicePresetName').value = name;
        return popup.saveVoicePreset();
    }

    beforeEach(async () => {
        const { manifestForVariant } = require('../model-catalog.js');
        local = {
            'mediapipeValidatedRevision:cpu': manifestForVariant('mediapipe', 'cpu').revision,
            'onnxValidatedRevision:q8': manifestForVariant('onnx', 'q8').revision,
        };
        mockInstalled.clear();
        for (const variant of ['cpu', 'q8', 'english']) mockInstalled.add(variant);
        mockExport.mockReset().mockImplementation(async () => ({ url: 'blob:x', release: jest.fn() }));
        await openPopup();
    });

    afterEach(() => harness.detachDocumentListeners());

    test('a blend survives a restart and is applied with its exact weights', async () => {
        byId('defaultSpeed').value = '1.5';
        expect(await save('  Evening  ')).toBe(true);
        expect(sync.voicePresets).toMatchObject([
            { name: 'Evening', backend: 'fastapi', voice: BLEND, speed: '1.5' },
        ]);

        await openPopup({ voice: 'af_bella', defaultSpeed: '1.0', voicePresets: sync.voicePresets });
        expect(byId('voicePresetList').textContent)
            .toContain('Kokoro server · af_sarah 55%, af_nicole 30%, af_sky 15% · 1.5x');
        expect(await popup.applyVoicePreset(popup.getVoicePresets()[0])).toBe(true);
        expect(sync).toMatchObject({ ttsBackend: 'fastapi', voice: BLEND, defaultSpeed: '1.5' });
    });

    test('names are required and unique, and presets can be renamed and removed', async () => {
        expect(await save(' ')).toBe(false);
        expect(status()).toBe('Give the preset a name.');
        await save('One');
        await save('Two');
        expect(await save('one')).toBe(false);
        expect(status()).toBe('Another preset already has this name.');

        presetButton('Rename Two').click();
        const input = document.querySelector('[aria-label="New name for Two"]');
        input.value = 'Three';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        await flush();
        presetButton('Remove One').click();
        await flush();
        expect(sync.voicePresets.map(({ name }) => name)).toEqual(['Three']);
    });

    test('a failed write keeps the old list', async () => {
        await save('One');
        browser.storage.sync.set.mockRejectedValueOnce(new Error('QUOTA'));
        expect(await save('Two')).toBe(false);
        expect(status()).toContain('QUOTA');
        expect(popup.getVoicePresets()).toHaveLength(1);
    });

    test('a server voice that is gone is named and nothing is changed', async () => {
        await save('Blend');
        const preset = popup.getVoicePresets()[0];
        await offerServerVoices(['af_sarah', 'af_nicole']);
        browser.storage.sync.set.mockClear();
        expect(await popup.applyVoicePreset(preset)).toBe(false);
        expect(status()).toContain('does not offer af_sky');
        expect(browser.storage.sync.set).not.toHaveBeenCalled();
    });

    test('a custom server voice that the list never shows can still be applied', async () => {
        const preset = { id: 'c', name: 'Mine', backend: 'fastapi', voice: 'my_clone', speed: '1.0' };
        await openPopup({ voicePresets: [preset] });
        await offerServerVoices(['af_sarah', 'my_clone']);
        expect(await popup.applyVoicePreset(preset)).toBe(true);
        expect(sync.voice).toBe('my_clone');
    });

    const LOCAL_PRESETS = [
        { id: 'm', name: 'Phone', backend: 'mediapipe', voice: 'bf_emma', speed: '1.0' },
        { id: 'o', name: 'Bella', backend: 'onnx', voice: 'voices/af_bella.bin', speed: '1.25' },
    ];

    test('a local preset without its voice cannot be applied and shows the download size', async () => {
        await openPopup({ voicePresets: LOCAL_PRESETS });
        expect(presetButton('Apply Phone').disabled).toBe(false);
        expect(presetButton('Apply Bella').disabled).toBe(true);
        expect(byId('voicePresetList').textContent).toContain('not installed. Download it (0.5 MB)');
        expect(await popup.applyVoicePreset(LOCAL_PRESETS[1])).toBe(false);
        expect(backend()).toBe('fastapi');
        expect(sync.ttsBackend).toBe('fastapi');
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    });

    test('an installed local preset switches the backend and keeps the server voice', async () => {
        mockInstalled.add('voice-af-bella');
        await openPopup({ voicePresets: LOCAL_PRESETS });
        expect(await popup.applyVoicePreset(LOCAL_PRESETS[1])).toBe(true);
        expect(sync).toMatchObject({
            ttsBackend: 'onnx', onnxVoiceAsset: 'voices/af_bella.bin', voice: BLEND, defaultSpeed: '1.25',
        });
        expect(byId('onnxVoiceContainer').hidden).toBe(false);
    });

    test('the popup shows the stored MediaPipe voice after a restart', async () => {
        await openPopup({ ttsBackend: 'mediapipe', mediaPipeVoice: 'bf_emma' });
        expect(byId('mediaPipeVoice').value).toBe('bf_emma');
    });

    test('of two quick choices the last one wins', async () => {
        mockInstalled.add('voice-af-bella');
        await openPopup({ voicePresets: LOCAL_PRESETS });
        const results = await Promise.all(LOCAL_PRESETS.map((preset) => popup.applyVoicePreset(preset)));
        expect(results).toEqual([false, true]);
        expect(sync.ttsBackend).toBe('onnx');
        expect(sync.mediaPipeVoice).toBeUndefined();
    });

    test('a save that started earlier does not bring the old voice back', async () => {
        await openPopup({ ttsBackend: 'mediapipe', mediaPipeVoice: 'af_sky', voicePresets: LOCAL_PRESETS });
        let release;
        const slowRead = new Promise((resolve) => { release = resolve; });
        browser.storage.local.get.mockImplementationOnce(async () => { await slowRead; return local; });
        const saving = popup.saveOptions();
        await flush();
        await popup.applyVoicePreset(LOCAL_PRESETS[0]);
        release();
        await saving;
        expect(sync.mediaPipeVoice).toBe('bf_emma');
    });

    describe('preview', () => {
        const previewStatus = () => byId('voicePreviewStatus').textContent;

        async function clickPreview() {
            byId('voicePreviewBtn').click();
            await flush();
        }

        test('uses the voice in the form and stores nothing', async () => {
            byId('voicePreviewText').value = 'Hello there.';
            byId('voicePreviewText').dispatchEvent(new Event('input'));
            await clickPreview();
            expect(mockExport).toHaveBeenCalledWith('Hello there.', expect.objectContaining({
                settings: expect.objectContaining({
                    pendingTtsBackend: 'fastapi', pendingVoice: BLEND,
                    pendingApiUrl: 'http://127.0.0.1:8880/v1/',
                }),
            }));
            expect(previewStatus()).toBe('Playing the sample.');
            expect(browser.storage.sync.set).not.toHaveBeenCalled();
            expect(browser.storage.local.set).not.toHaveBeenCalled();
            await clickPreview();
            expect(audios[0].pause).toHaveBeenCalled();
            expect(previewStatus()).toBe('');
        });

        test('a local voice that is not ready fails without using the server', async () => {
            await openPopup({ ttsBackend: 'mediapipe' });
            mockInstalled.delete('cpu');
            await clickPreview();
            expect(previewStatus()).toMatch(/no longer installed/);
            expect(mockExport).not.toHaveBeenCalled();
        });

        test('a local voice is sent to its own backend', async () => {
            await openPopup({ ttsBackend: 'mediapipe', mediaPipeVoice: 'bf_emma' });
            await clickPreview();
            const { settings } = mockExport.mock.calls[0][1];
            expect(settings).toMatchObject({ pendingTtsBackend: 'mediapipe', pendingLocalVoice: 'bf_emma' });
            expect(settings.pendingApiUrl).toBeUndefined();
        });

        test.each([
            ['editing the sample', () => byId('voicePreviewText').dispatchEvent(new Event('input'))],
            ['removing a voice', () => document.querySelector('.remove-voice').click()],
            ['closing the popup', () => window.dispatchEvent(new Event('pagehide'))],
        ])('%s cancels the preview', async (_, act) => {
            mockExport.mockImplementation(() => new Promise(() => {}));
            await clickPreview();
            const { signal } = mockExport.mock.calls.at(-1)[1];
            expect(signal.aborted).toBe(false);
            act();
            expect(signal.aborted).toBe(true);
        });
    });
});
