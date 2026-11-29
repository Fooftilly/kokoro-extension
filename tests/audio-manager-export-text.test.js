/** @jest-environment jsdom */
import { installImmediateModelLocks } from './helpers/model-locks.js';
import { AudioManager } from '../audio-manager.js';
import { MediaPipeKokoroProvider } from '../mediapipe-provider.js';

jest.mock('../mediapipe-provider.js', () => ({
    MediaPipeKokoroProvider: jest.fn(),
}));
jest.mock('../onnx-provider.js', () => ({ OnnxKokoroProvider: jest.fn() }));

const pcm = () => ({ samples: new Float32Array([0.2, -0.15, 0.1]), sampleRateHz: 24000 });

const MEDIA_PIPE_SETTINGS = Object.freeze({
    pendingTtsBackend: 'mediapipe',
    pendingMediaPipeVariant: 'cpu',
    pendingLocalVoice: 'af_heart',
});

const FASTAPI_SETTINGS = Object.freeze({
    pendingTtsBackend: 'fastapi',
    pendingApiUrl: 'http://127.0.0.1:8880/',
    pendingVoice: 'af_heart',
});

function createExportProvider() {
    return {
        initialize: jest.fn(async () => {}),
        synthesize: jest.fn(async () => pcm()),
        cancel: jest.fn(async () => {}),
        close: jest.fn(async () => {}),
    };
}

function installExportBrowserMocks(storage = MEDIA_PIPE_SETTINGS) {
    global.browser = {
        storage: { local: { get: jest.fn(async () => ({ ...storage })) } },
        runtime: { sendMessage: jest.fn() },
    };
    URL.createObjectURL = jest.fn(() => 'blob:export-text');
    URL.revokeObjectURL = jest.fn();
}

describe('AudioManager.exportAudioForText (#197 document export)', () => {
    let manager;
    let provider;

    beforeEach(() => {
        jest.clearAllMocks();
        provider = createExportProvider();
        MediaPipeKokoroProvider.mockImplementation(() => provider);
        installExportBrowserMocks();
        installImmediateModelLocks();
        manager = new AudioManager();
        manager.setSentences([{ text: 'Playback sentence only.' }]);
    });

    test('synthesizes export text without changing playback sentences', async () => {
        const result = await manager.exportAudioForText(
            'Document chapter sentence.', { settings: MEDIA_PIPE_SETTINGS });
        expect(result.url).toBe('blob:export-text');
        expect(manager.sentences).toEqual([{ text: 'Playback sentence only.' }]);
        expect(provider.synthesize).toHaveBeenCalledWith(
            'Document chapter sentence.', { voiceId: 'af_heart' });
        expect(manager.audioCache.size).toBe(0);
        result.release();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:export-text');
    });

    test('omitted settings override uses the loaded session snapshot', async () => {
        manager.setDefaultSettings(MEDIA_PIPE_SETTINGS);
        browser.storage.local.get.mockResolvedValue({
            ...FASTAPI_SETTINGS,
            pendingTtsBackend: 'fastapi',
        });
        await manager.exportAudioForText('Use session snapshot.');
        expect(provider.synthesize).toHaveBeenCalledWith(
            'Use session snapshot.', { voiceId: 'af_heart' });
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    });

    test('abort signal cancels in-flight export synthesis', async () => {
        const started = {};
        started.promise = new Promise(resolve => { started.resolve = resolve; });
        provider.synthesize.mockImplementation(async () => {
            started.resolve();
            await new Promise(resolve => setTimeout(resolve, 40));
            return pcm();
        });
        const controller = new AbortController();
        const pending = manager.exportAudioForText('Hang this export.', {
            settings: MEDIA_PIPE_SETTINGS,
            signal: controller.signal,
        });
        await started.promise;
        await new Promise(resolve => setTimeout(resolve, 0));
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(provider.cancel).toHaveBeenCalled();
        expect(manager.sentences).toEqual([{ text: 'Playback sentence only.' }]);
    });

    test('abort cancels remote FastAPI export before eviction', async () => {
        browser.storage.local.get.mockResolvedValue({ ...FASTAPI_SETTINGS });
        let resolveRemote;
        let holdFirstFetch = true;
        browser.runtime.sendMessage.mockImplementation((message) => {
            if (message?.action === 'FETCH_TTS_AUDIO') {
                if (holdFirstFetch) {
                    holdFirstFetch = false;
                    return new Promise(resolve => { resolveRemote = resolve; });
                }
                return Promise.resolve({
                    success: true,
                    dataUrl: 'data:audio/mpeg;base64,QUJD',
                });
            }
            if (message?.action === 'CANCEL_FETCH_TTS_AUDIO') {
                return Promise.resolve({ success: true });
            }
            return Promise.resolve({});
        });
        const controller = new AbortController();
        const pending = manager.exportAudioForText('Remote export sentence.', {
            settings: FASTAPI_SETTINGS,
            signal: controller.signal,
        });
        for (let i = 0; i < 20 && !resolveRemote; i++) {
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        expect(resolveRemote).toEqual(expect.any(Function));
        controller.abort();
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({ action: 'CANCEL_FETCH_TTS_AUDIO' }));
        // Background eventually settles the FETCH promise; eviction still
        // forces AbortError even if the body arrived.
        resolveRemote({ success: true, dataUrl: 'data:audio/mpeg;base64,xx' });
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        // Late remote completion must not poison the shared request lane.
        const next = await manager.exportAudioForText(
            'After cancel.', { settings: FASTAPI_SETTINGS });
        expect(next.url).toMatch(/^data:audio\/mpeg/);
        next.release();
    });
});
