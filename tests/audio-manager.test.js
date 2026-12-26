/**
 * @jest-environment jsdom
 */

import {
    AudioManager,
    fingerprintAudioSettings,
} from '../audio-manager.js';
import { OnnxKokoroProvider } from '../onnx-provider.js';
import { MediaPipeKokoroProvider } from '../mediapipe-provider.js';
import { installImmediateModelLocks } from './helpers/model-locks.js';

jest.mock('../onnx-provider.js', () => ({ OnnxKokoroProvider: jest.fn() }));
jest.mock('../mediapipe-provider.js', () => ({ MediaPipeKokoroProvider: jest.fn() }));

// Mock browser API
global.browser = {
    storage: {
        local: {
            get: jest.fn()
        }
    },
    runtime: {
        sendMessage: jest.fn()
    }
};

const localVoiceSettings = (voice) => ({
    pendingTtsBackend: 'mediapipe',
    pendingMediaPipeVariant: 'cpu',
    pendingLocalVoice: voice,
});

function installMediaPipeBlobUrls(...urls) {
    const synthesize = jest.fn(async () => ({
        samples: new Float32Array([0.2, -0.1, 0.3]), sampleRateHz: 24000,
    }));
    MediaPipeKokoroProvider.mockImplementation(() => ({
        initialize: jest.fn(async () => {}),
        synthesize, cancel: jest.fn(async () => {}), close: jest.fn(async () => {}),
    }));
    let i = 0;
    URL.createObjectURL = jest.fn(() => urls[Math.min(i++, urls.length - 1)]);
    URL.revokeObjectURL = jest.fn();
    return synthesize;
}

describe('AudioManager', () => {
    let audioManager;

    beforeEach(() => {
        // Ensure mock is clean and has default behavior if needed
        jest.clearAllMocks();

        // Setup default mocks behavior
        browser.storage.local.get.mockImplementation(async () => {
            return {
                pendingVoice: 'af_heart',
                pendingApiUrl: 'http://localhost:8880',
                pendingNormalizationOptions: {}
            };
        });

        installImmediateModelLocks();
        audioManager = new AudioManager();
    });

    test('ONNX selection plays local WAV without contacting FastAPI', async () => {
        const synthesize = jest.fn(async () => ({
            samples: new Float32Array([0.2, -0.1, 0.3]), sampleRateHz: 24000,
        }));
        OnnxKokoroProvider.mockImplementation(() => ({
            initialize: jest.fn(async () => {}),
            synthesize, cancel: jest.fn(async () => {}), close: jest.fn(async () => {}),
        }));
        URL.createObjectURL = jest.fn(() => 'blob:onnx-offline');
        browser.storage.local.get.mockResolvedValue({
            pendingTtsBackend: 'onnx', pendingVoice: 'af_heart',
            pendingApiUrl: 'http://localhost:8880',
        });
        audioManager.setSentences([{ text: 'Private text' }]);
        await expect(audioManager.getAudio(0)).resolves.toBe('blob:onnx-offline');
        expect(OnnxKokoroProvider).toHaveBeenCalledWith({
            variant: 'q8', voiceAssetPath: 'voices/af.bin',
        });
        expect(synthesize).toHaveBeenCalledWith('Private text', { speed: 1, spellUnknownWords: true });
        expect(URL.createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    });

    test('ONNX missing data or dictionary fails closed without server fallback', async () => {
        const initialize = jest.fn(async () => {});
        const synthesize = jest.fn().mockRejectedValue(new Error(
            'English dictionary missing; use model manager to install it.'));
        OnnxKokoroProvider.mockImplementation(() => ({
            initialize, synthesize, cancel: jest.fn(async () => {}), close: jest.fn(async () => {}),
        }));
        URL.createObjectURL = jest.fn();
        browser.storage.local.get.mockResolvedValue({
            pendingTtsBackend: 'onnx', pendingApiUrl: 'http://localhost:8880',
        });
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            audioManager.setSentences([{ text: 'Unsupported English sentence' }]);
            await expect(audioManager.getAudio(0)).rejects.toThrow(/English dictionary missing/);
            await expect(audioManager.getAudio(0)).rejects.toThrow(/English dictionary missing/);
            expect(synthesize).toHaveBeenCalledTimes(2); // User can retry after repair.
            // #179: AudioManager must not eagerly initialize ONNX before
            // dictionary / text preflight inside synthesize.
            expect(initialize).not.toHaveBeenCalled();
            expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
            expect(URL.createObjectURL).not.toHaveBeenCalled();
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('unknown explicit backend fails closed rather than contacting FastAPI', async () => {
        browser.storage.local.get.mockResolvedValue({
            pendingTtsBackend: 'unknown', pendingApiUrl: 'http://localhost:8880',
        });
        audioManager.setSentences([{ text: 'Confidential text' }]);
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await expect(audioManager.getAudio(0)).rejects.toThrow(/Unknown Kokoro TTS backend/);
            expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('clear rejects a request whose settings were still loading without dispatching it', async () => {
        let releaseSettings;
        browser.storage.local.get.mockImplementation(() => new Promise(resolve => {
            releaseSettings = resolve;
        }));
        audioManager.setSentences([{ text: 'Old private text' }]);
        const previous = audioManager.getAudio(0);
        audioManager.clear();
        releaseSettings({
            pendingTtsBackend: 'fastapi', pendingApiUrl: 'http://localhost:8880',
        });
        await expect(previous).rejects.toMatchObject({ name: 'AbortError' });
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    });

    test('clear cancels both in-flight remote results and older queued requests', async () => {
        let notifyStarted;
        const started = new Promise(resolve => { notifyStarted = resolve; });
        let finishRemote;
        browser.runtime.sendMessage.mockImplementationOnce(() => {
            notifyStarted();
            return new Promise(resolve => { finishRemote = resolve; });
        });
        audioManager.setSentences([{ text: 'First' }, { text: 'Second' }]);
        const first = audioManager.getAudio(0);
        const second = audioManager.getAudio(1);
        await started;
        audioManager.clear();
        finishRemote({ success: true, dataUrl: 'data:audio/mpeg;base64,stale' });
        await expect(first).rejects.toMatchObject({ name: 'AbortError' });
        await expect(second).rejects.toMatchObject({ name: 'AbortError' });
        const actions = () => browser.runtime.sendMessage.mock.calls.map(([{ action }]) => action);
        expect(actions()).toEqual(['FETCH_TTS_AUDIO', 'CANCEL_FETCH_TTS_AUDIO']);
        const [[request], [cancel]] = browser.runtime.sendMessage.mock.calls;
        expect(cancel.requestId).toBe(request.requestId);

        browser.runtime.sendMessage.mockResolvedValueOnce({
            success: true, dataUrl: 'data:audio/mpeg;base64,new',
        });
        audioManager.setSentences([{ text: 'New' }]);
        await expect(audioManager.getAudio(0)).resolves.toBe('data:audio/mpeg;base64,new');
        expect(actions().slice(2)).toEqual(['FETCH_TTS_AUDIO']);
    });

    test('an export can ask the server for PCM, playback asks for MP3 (#412)', async () => {
        browser.runtime.sendMessage.mockResolvedValue({ success: true, dataUrl: 'data:audio/pcm;base64,AAA=' });
        const { url } = await audioManager.exportAudioForText('One.', { responseFormat: 'pcm' });
        expect(url).toBe('data:audio/pcm;base64,AAA=');
        await audioManager.exportAudioForText('One.');
        audioManager.setSentences([{ text: 'Two.' }]);
        await audioManager.getAudio(0);
        expect(browser.runtime.sendMessage.mock.calls.filter(([{ action }]) => action === 'FETCH_TTS_AUDIO')
            .map(([{ payload }]) => payload.response_format)).toEqual(['pcm', 'mp3', 'mp3']);
    });

    test('a failed sentence request is retried rather than permanently cached', async () => {
        const logger = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            browser.runtime.sendMessage
                .mockResolvedValueOnce({ success: false, error: 'Temporary TTS error' })
                .mockResolvedValueOnce({ success: true, dataUrl: 'data:audio/mpeg;base64,retry' });
            audioManager.setSentences([{ text: 'Retry me' }]);
            await expect(audioManager.getAudio(0)).rejects.toThrow('Temporary TTS error');
            await expect(audioManager.getAudio(0)).resolves.toBe('data:audio/mpeg;base64,retry');
            expect(browser.runtime.sendMessage).toHaveBeenCalledTimes(2);
        } finally {
            logger.mockRestore();
        }
    });

    test('should fetch audio via background and cache it', async () => {
        // Mock background fetch success
        browser.runtime.sendMessage.mockResolvedValue({
            success: true,
            dataUrl: 'data:audio/mpeg;base64,mockdata'
        });

        audioManager.setSentences([{ text: 'Hello world' }]);

        // Call getAudio
        const urlPromise = audioManager.getAudio(0);
        const url = await urlPromise;

        expect(url).toBe('data:audio/mpeg;base64,mockdata');
        expect(browser.storage.local.get).toHaveBeenCalled();
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                action: 'FETCH_TTS_AUDIO',
                endpoint: expect.stringContaining('http://localhost:8880'),
                payload: expect.objectContaining({
                    input: 'Hello world'
                })
            })
        );
    });

    test('should return cached promise result if called twice', async () => {
        browser.runtime.sendMessage.mockResolvedValue({
            success: true,
            dataUrl: 'data:audio/mpeg;base64,mockdata'
        });

        audioManager.setSentences([{ text: 'Test' }]);

        const p1 = audioManager.getAudio(0);
        const p2 = audioManager.getAudio(0);

        await Promise.all([p1, p2]);

        expect(browser.runtime.sendMessage).toHaveBeenCalledTimes(1);
    });

    test('should handle background fetch errors', async () => {
        browser.runtime.sendMessage.mockResolvedValue({
            success: false,
            error: 'API Error: 500 Internal Server Error'
        });

        // Suppress console.error for this test
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => { });

        audioManager.setSentences([{ text: 'Error' }]);

        await expect(audioManager.getAudio(0)).rejects.toThrow('API Error: 500 Internal Server Error');

        consoleSpy.mockRestore();
    });

    test('export settings snapshot keeps local synthesis when storage flips to FastAPI', async () => {
        const synthesize = jest.fn(async () => ({
            samples: new Float32Array([0.2, -0.1, 0.3]), sampleRateHz: 24000,
        }));
        MediaPipeKokoroProvider.mockImplementation(() => ({
            initialize: jest.fn(async () => {}),
            synthesize, cancel: jest.fn(async () => {}), close: jest.fn(async () => {}),
        }));
        URL.createObjectURL = jest.fn(() => 'blob:export-local');

        const snapshot = {
            pendingTtsBackend: 'mediapipe',
            pendingMediaPipeVariant: 'cpu',
            pendingLocalVoice: 'af_heart',
            pendingApiUrl: 'http://private-server.example/v1/',
            pendingVoice: 'af_sarah',
        };
        // Shared pending* now claims FastAPI (other tab / popup), but export
        // must keep using the immutable local snapshot.
        browser.storage.local.get.mockResolvedValue({
            pendingTtsBackend: 'fastapi',
            pendingApiUrl: 'http://private-server.example/v1/',
            pendingVoice: 'af_sarah',
        });
        audioManager.setSentences([{ text: 'Keep local' }, { text: 'Still local' }]);

        await expect(audioManager.getAudio(0, { settings: snapshot }))
            .resolves.toBe('blob:export-local');
        await expect(audioManager.getAudio(1, { settings: snapshot }))
            .resolves.toBe('blob:export-local');

        expect(synthesize).toHaveBeenCalledTimes(2);
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
        expect(browser.storage.local.get).not.toHaveBeenCalled();
        expect(fingerprintAudioSettings(snapshot)).toContain('mediapipe');
    });

    test('mismatched settings snapshot does not reuse a FastAPI cache entry', async () => {
        browser.runtime.sendMessage.mockResolvedValue({
            success: true,
            dataUrl: 'data:audio/mpeg;base64,remote',
        });
        browser.storage.local.get.mockResolvedValue({
            pendingTtsBackend: 'fastapi',
            pendingApiUrl: 'http://localhost:8880/v1/',
            pendingVoice: 'af_sarah',
        });
        const synthesize = jest.fn(async () => ({
            samples: new Float32Array([0.2, -0.1, 0.3]), sampleRateHz: 24000,
        }));
        MediaPipeKokoroProvider.mockImplementation(() => ({
            initialize: jest.fn(async () => {}),
            synthesize, cancel: jest.fn(async () => {}), close: jest.fn(async () => {}),
        }));
        URL.createObjectURL = jest.fn(() => 'blob:local-after-flip');

        audioManager.setSentences([{ text: 'One sentence' }]);
        await expect(audioManager.getAudio(0)).resolves.toBe('data:audio/mpeg;base64,remote');
        expect(browser.runtime.sendMessage).toHaveBeenCalledTimes(1);

        const localSnapshot = {
            pendingTtsBackend: 'mediapipe',
            pendingMediaPipeVariant: 'cpu',
            pendingLocalVoice: 'af_heart',
        };
        await expect(audioManager.getAudio(0, { settings: localSnapshot }))
            .resolves.toBe('blob:local-after-flip');
        expect(synthesize).toHaveBeenCalledTimes(1);
        expect(browser.runtime.sendMessage).toHaveBeenCalledTimes(1);
    });

    test('pinned mismatched cache detaches without leaking the new Blob URL', async () => {
        installMediaPipeBlobUrls('blob:first', 'blob:second');
        const localA = localVoiceSettings('af_heart');
        const localB = localVoiceSettings('af_bella');
        audioManager.setSentences([{ text: 'Cached then exported' }]);
        await expect(audioManager.getAudio(0, { settings: localA }))
            .resolves.toBe('blob:first');
        const release = audioManager.pinAudio(0);
        await expect(audioManager.getAudio(0, { settings: localB }))
            .resolves.toBe('blob:second');
        // New URL is cached/pinnable; first URL stays owned by the pin until release.
        expect(audioManager.objectUrls.has('blob:first')).toBe(true);
        expect(audioManager.objectUrls.has('blob:second')).toBe(true);
        expect(audioManager.audioCache.get(0).settingsKey)
            .toBe(fingerprintAudioSettings(localB));
        release();
        // Detached pin URL must revoke on final lease release (same generation).
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:first');
        expect(audioManager.objectUrls.has('blob:first')).toBe(false);
        audioManager.retainWindow(0, 0, 0);
        // Live cache URL for voice B must survive pin release.
        expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:second');
        expect(audioManager.objectUrls.has('blob:second')).toBe(true);
    });

    test('final pin release revokes a settings-detached Blob URL while playback keeps the new one', async () => {
        installMediaPipeBlobUrls('blob:owned-old', 'blob:owned-new');
        const localA = localVoiceSettings('af_heart');
        const localB = localVoiceSettings('af_bella');
        audioManager.setSentences([{ text: 'Lease ownership' }]);
        await expect(audioManager.getAudio(0, { settings: localA }))
            .resolves.toBe('blob:owned-old');
        const downloadPin = audioManager.pinAudio(0);
        await expect(audioManager.getAudio(0, { settings: localB }))
            .resolves.toBe('blob:owned-new');
        audioManager.retainWindow(0);
        expect(audioManager.objectUrls.has('blob:owned-old')).toBe(true);
        expect(audioManager.objectUrls.has('blob:owned-new')).toBe(true);
        downloadPin();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:owned-old');
        expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:owned-new');
        expect(audioManager.audioCache.get(0).url).toBe('blob:owned-new');
    });

    test('settings-matched pin before getAudio does not bind a mismatched Blob URL', async () => {
        installMediaPipeBlobUrls('blob:voice-a', 'blob:voice-b');
        const localA = localVoiceSettings('af_heart');
        const localB = localVoiceSettings('af_bella');
        audioManager.setSentences([{ text: 'Export under new voice' }]);
        await expect(audioManager.getAudio(0, { settings: localA }))
            .resolves.toBe('blob:voice-a');
        // Export lease for voice B must not pin voice A's blob.
        const release = audioManager.pinAudio(0, { settings: localB });
        await expect(audioManager.getAudio(0, { settings: localB }))
            .resolves.toBe('blob:voice-b');
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:voice-a');
        expect(audioManager.objectUrls.has('blob:voice-b')).toBe(true);
        expect(audioManager.audioCache.get(0).settingsKey)
            .toBe(fingerprintAudioSettings(localB));
        release();
    });

    test('defaultSettings from document load are used without re-reading storage', async () => {
        installMediaPipeBlobUrls('blob:session');
        audioManager.setDefaultSettings(localVoiceSettings('af_heart'));
        // Storage now claims FastAPI (other tab), but session defaults win.
        browser.storage.local.get.mockResolvedValue({
            pendingTtsBackend: 'fastapi',
            pendingApiUrl: 'http://evil.example/v1/',
        });
        audioManager.setSentences([{ text: 'Session bound' }]);
        await expect(audioManager.getAudio(0)).resolves.toBe('blob:session');
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
        expect(browser.storage.local.get).not.toHaveBeenCalled();
    });
});
