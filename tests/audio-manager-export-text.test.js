/** @jest-environment jsdom */
import { installImmediateModelLocks } from './helpers/model-locks.js';
import { AudioManager } from '../audio-manager.js';
import { MediaPipeKokoroProvider } from '../mediapipe-provider.js';

jest.mock('../mediapipe-provider.js', () => ({
    MediaPipeKokoroProvider: jest.fn(),
}));
jest.mock('../onnx-provider.js', () => ({ OnnxKokoroProvider: jest.fn() }));

const pcm = () => ({ samples: new Float32Array([0.2, -0.15, 0.1]), sampleRateHz: 24000 });

describe('AudioManager.exportAudioForText (#197 document export)', () => {
    let manager;
    let provider;

    beforeEach(() => {
        jest.clearAllMocks();
        provider = {
            initialize: jest.fn(async () => {}),
            synthesize: jest.fn(async () => pcm()),
            cancel: jest.fn(async () => {}),
            close: jest.fn(async () => {}),
        };
        MediaPipeKokoroProvider.mockImplementation(() => provider);
        global.browser = {
            storage: { local: { get: jest.fn(async () => ({
                pendingTtsBackend: 'mediapipe',
                pendingMediaPipeVariant: 'cpu',
                pendingLocalVoice: 'af_heart',
            })) } },
            runtime: { sendMessage: jest.fn() },
        };
        URL.createObjectURL = jest.fn(() => 'blob:export-text');
        URL.revokeObjectURL = jest.fn();
        installImmediateModelLocks();
        manager = new AudioManager();
        manager.setSentences([{ text: 'Playback sentence only.' }]);
    });

    test('synthesizes export text without changing playback sentences', async () => {
        const settings = {
            pendingTtsBackend: 'mediapipe',
            pendingMediaPipeVariant: 'cpu',
            pendingLocalVoice: 'af_heart',
        };
        const result = await manager.exportAudioForText('Document chapter sentence.', {
            settings,
        });
        expect(result.url).toBe('blob:export-text');
        expect(manager.sentences).toEqual([{ text: 'Playback sentence only.' }]);
        expect(provider.synthesize).toHaveBeenCalledWith(
            'Document chapter sentence.', { voiceId: 'af_heart' });
        expect(manager.audioCache.size).toBe(0);
        result.release();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:export-text');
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
            settings: {
                pendingTtsBackend: 'mediapipe',
                pendingMediaPipeVariant: 'cpu',
                pendingLocalVoice: 'af_heart',
            },
            signal: controller.signal,
        });
        await started.promise;
        await new Promise(resolve => setTimeout(resolve, 0));
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(manager.sentences).toEqual([{ text: 'Playback sentence only.' }]);
    });
});
