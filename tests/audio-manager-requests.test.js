/** What the audio manager asks the server for, and which clips it keeps (#225). */
import { installImmediateModelLocks } from './helpers/model-locks.js';
import { AUDIO_SETTINGS_KEYS, AudioManager, fingerprintAudioSettings } from '../audio-manager.js';
import { MediaPipeKokoroProvider } from '../mediapipe-provider.js';
import { OnnxKokoroProvider } from '../onnx-provider.js';

jest.mock('../mediapipe-provider.js', () => ({ MediaPipeKokoroProvider: jest.fn() }));
jest.mock('../onnx-provider.js', () => ({ OnnxKokoroProvider: jest.fn() }));

const SERVER = Object.freeze({
    pendingTtsBackend: 'fastapi', pendingApiUrl: 'http://127.0.0.1:8880/v1/',
    pendingVoice: 'af_heart', pendingNormalizationOptions: { normalize: false },
});
const LOCAL = Object.freeze({ pendingTtsBackend: 'mediapipe', pendingLocalVoice: 'af_heart' });
const OTHER_VOICE = Object.freeze({ ...LOCAL, pendingLocalVoice: 'am_adam' });
const ABORTED = { name: 'AbortError', message: expect.stringMatching(/cancelled/) };

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('AudioManager requests and clips', () => {
    let manager;
    let provider;
    let answer;
    const requests = () => browser.runtime.sendMessage.mock.calls
        .map(([message]) => message).filter(({ action }) => action === 'FETCH_TTS_AUDIO');
    const revoked = () => URL.revokeObjectURL.mock.calls.map(([url]) => url);

    beforeEach(() => {
        jest.clearAllMocks();
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        answer = async ({ payload }) => ({ success: true, dataUrl: 'data:' + payload.input });
        let clips = 0;
        URL.createObjectURL = jest.fn(() => 'blob:' + (++clips));
        URL.revokeObjectURL = jest.fn();
        provider = {
            initialize: jest.fn(async () => {}),
            synthesize: jest.fn(async () => ({ samples: new Float32Array([0.2]), sampleRateHz: 24000 })),
            cancel: jest.fn(async () => {}),
            close: jest.fn(async () => {}),
        };
        MediaPipeKokoroProvider.mockImplementation(() => provider);
        OnnxKokoroProvider.mockImplementation(() => provider);
        global.browser = {
            storage: { local: { get: jest.fn(async () => ({ ...SERVER })) } },
            runtime: { sendMessage: jest.fn(async (message) => (
                message.action === 'FETCH_TTS_AUDIO' ? answer(message) : undefined)) },
        };
        installImmediateModelLocks();
        manager = new AudioManager();
        manager.setSentences(['Zero.', 'One.', 'Two.', 'Three.'].map((text) => ({ text })));
    });

    afterEach(() => jest.restoreAllMocks());

    test('the server gets the sentence, voice and normalization, and a new id each time', async () => {
        manager.setDefaultSettings(SERVER);
        await expect(manager.getAudio(1)).resolves.toBe('data:One.');
        await manager.getAudio(2);
        expect(requests()[0]).toEqual({
            action: 'FETCH_TTS_AUDIO', backend: 'fastapi', requestId: expect.stringMatching(/^tts-\d+-.{16}/),
            endpoint: 'http://127.0.0.1:8880/v1/audio/speech',
            payload: {
                model: 'kokoro', input: 'One.', voice: 'af_heart', response_format: 'mp3', speed: 1,
                normalization_options: { normalize: false },
            },
        });
        expect(requests()[1].requestId).not.toBe(requests()[0].requestId);
        expect(browser.storage.local.get).not.toHaveBeenCalled();
    });

    test('without a snapshot, the stored settings are read', async () => {
        await manager.getAudio(0);
        expect(browser.storage.local.get).toHaveBeenCalledWith([...AUDIO_SETTINGS_KEYS]);
        expect(requests()[0].payload.voice).toBe('af_heart');
    });

    test.each([
        ['no server address', { ...SERVER, pendingApiUrl: '' }, null, 'Missing API URL'],
        ['an unreachable server', SERVER, { success: false, error: 'Failed to fetch' },
            'Connection failed. Is Kokoro-FastAPI running on http://127.0.0.1:8880/v1/?'],
        ['an error from the server', SERVER, { success: false, error: 'HTTP 500' }, 'HTTP 500'],
        ['no reason', SERVER, { success: false }, 'Background fetch failed'],
        ['no answer', SERVER, undefined, 'Background fetch failed'],
    ])('%s is reported, and the next try asks again', async (_, settings, result, message) => {
        const working = answer;
        answer = async () => result;
        await expect(manager.getAudio(0, { settings })).rejects.toThrow(message);
        answer = working;
        await expect(manager.getAudio(0, { settings: SERVER })).resolves.toBe('data:Zero.');
    });

    test('a request that the background cancelled is not an error', async () => {
        answer = async () => ({ aborted: true });
        await expect(manager.getAudio(0)).rejects.toMatchObject(ABORTED);
        expect(console.error).not.toHaveBeenCalled();
    });

    test('a clip that arrives after a reset is not used, nor is what was waiting for it', async () => {
        let arrive;
        answer = () => new Promise((resolve) => { arrive = resolve; });
        const running = manager.getAudio(0, { settings: SERVER });
        const waiting = manager.getAudio(1, { settings: SERVER });
        const reading = manager.getAudio(2); // still reads the stored settings
        await settled();
        manager.clear();
        arrive({ success: true, dataUrl: 'data:late' });
        for (const audio of [running, waiting, reading]) await expect(audio).rejects.toMatchObject(ABORTED);
        expect(requests()).toHaveLength(1);
    });

    test('sentences that do not exist are never requested', async () => {
        for (const index of [-1, 4, 0.5, null]) {
            await expect(manager.getAudio(index)).resolves.toBeNull();
            manager.prefetch(index);
            expect(() => manager.prioritizeNavigation(index)).toThrow(RangeError);
            expect(() => manager.retainWindow(index)).toThrow(RangeError);
        }
        for (const size of [-1, 0.5]) {
            expect(() => manager.retainWindow(0, size, 0)).toThrow(RangeError);
            expect(() => manager.retainWindow(0, 0, size)).toThrow(RangeError);
        }
        await settled();
        expect(requests()).toEqual([]);
        expect(console.warn).not.toHaveBeenCalled();
    });

    test('a prefetch fills the cache once; its failure is only a warning', async () => {
        manager.prefetch(0);
        manager.prefetch(0);
        await expect(manager.getAudio(0)).resolves.toBe('data:Zero.');
        expect(requests()).toHaveLength(1);
        answer = async () => ({ success: false, error: 'HTTP 500' });
        manager.prefetch(1);
        await settled();
        expect(console.warn).toHaveBeenCalledTimes(1);
        answer = async () => ({ aborted: true });
        manager.prefetch(2);
        await settled();
        expect(console.warn).toHaveBeenCalledTimes(1);
    });

    test('every setting that changes the sound makes another clip', () => {
        const base = Object.fromEntries(AUDIO_SETTINGS_KEYS.map((key) => [key, 'x']));
        const all = [base, ...AUDIO_SETTINGS_KEYS.map((key) => ({ ...base, [key]: 'y' })),
            { ...base, pendingNormalizationOptions: { a: 1 } }, { ...base, pendingNormalizationOptions: { a: 2 } },
            { pendingVoice: 'ab' }, { pendingVoice: 'a', pendingApiUrl: 'b' }, {}];
        expect(new Set(all.map(fingerprintAudioSettings)).size).toBe(all.length);
        expect(AUDIO_SETTINGS_KEYS).toEqual(expect.arrayContaining([
            'pendingVoice', 'pendingApiUrl', 'pendingNormalizationOptions', 'pendingTtsBackend',
            'pendingMediaPipeVariant', 'pendingLocalVoice', 'pendingOnnxVoiceAsset']));
        expect(fingerprintAudioSettings(null)).toBe(fingerprintAudioSettings({ pendingVoice: null }));
    });

    test('another voice replaces the clip, but not under a running download', async () => {
        const first = await manager.getAudio(0, { settings: LOCAL });
        expect(await manager.getAudio(0, { settings: LOCAL })).toBe(first);
        const second = await manager.getAudio(0, { settings: OTHER_VOICE });
        expect(second).not.toBe(first);
        expect(revoked()).toEqual([first]);

        const release = manager.pinAudio(0, { settings: OTHER_VOICE });
        const third = await manager.getAudio(0, { settings: LOCAL });
        expect(third).not.toBe(second);
        expect(revoked()).toEqual([first]);
        release();
        expect(revoked()).toEqual([first, second]);
        expect(await manager.getAudio(0, { settings: LOCAL })).toBe(third);
    });

    test('two downloads of one clip: it goes when the last one ends, outside the window', async () => {
        const url = await manager.getAudio(0, { settings: LOCAL });
        const releases = [manager.pinAudio(0), manager.pinAudio(0)];
        manager.retainWindow(3, 0, 0);
        releases[0]();
        expect(revoked()).toEqual([]);
        releases[1]();
        expect(revoked()).toEqual([url]);
        expect(manager.audioCache.has(0)).toBe(false);
    });

    test('two downloads across a reset: the clip goes when the last one ends', async () => {
        const url = await manager.getAudio(0, { settings: LOCAL });
        const other = await manager.getAudio(1, { settings: LOCAL });
        const releases = [manager.pinAudio(0), manager.pinAudio(0)];
        manager.clear();
        expect(revoked()).toEqual([other]);
        releases[0]();
        expect(revoked()).toEqual([other]);
        releases[1]();
        expect(revoked()).toEqual([other, url]);
    });

    test('the end of a download leaves a clip that is still in the window', async () => {
        const url = await manager.getAudio(1, { settings: LOCAL });
        const release = manager.pinAudio(1);
        manager.retainWindow(1);
        release();
        expect(revoked()).toEqual([]);
        expect(await manager.getAudio(1, { settings: LOCAL })).toBe(url);
    });

    test('ONNX gets its voice; another voice, backend or variant gets another engine', async () => {
        const settings = { pendingTtsBackend: 'onnx' };
        await manager.getAudio(0, { settings });
        await manager.getAudio(1, { settings });
        await manager.getAudio(2, { settings: { ...settings, pendingOnnxVoiceAsset: 'voices/am.bin' } });
        expect(OnnxKokoroProvider.mock.calls).toEqual([
            [{ variant: 'q8', voiceAssetPath: 'voices/af.bin' }],
            [{ variant: 'q8', voiceAssetPath: 'voices/am.bin' }],
        ]);
        expect(provider.close).toHaveBeenCalledTimes(1);
        await manager.getAudio(3, { settings: LOCAL });
        await manager.getAudio(0, { settings: { ...LOCAL, pendingMediaPipeVariant: 'gpu' } });
        expect(MediaPipeKokoroProvider.mock.calls).toEqual([[{ variant: 'cpu' }], [{ variant: 'gpu' }]]);
    });

    test('a reset while the model loads never reaches synthesis', async () => {
        let load;
        provider.initialize.mockImplementation(() => new Promise((resolve) => { load = resolve; }));
        const audio = manager.getAudio(0, { settings: LOCAL });
        await settled();
        manager.clear();
        load();
        await expect(audio).rejects.toMatchObject(ABORTED);
        expect(provider.synthesize).not.toHaveBeenCalled();
    });

    test('an export refuses empty text and a signal that is already aborted', async () => {
        for (const text of ['', ' \n', undefined]) {
            await expect(manager.exportAudioForText(text, { settings: SERVER })).rejects.toThrow('Export text required');
        }
        const controller = new AbortController();
        controller.abort();
        await expect(manager.exportAudioForText('Text.', { settings: SERVER, signal: controller.signal }))
            .rejects.toMatchObject(ABORTED);
        await expect(manager.getAudio(0, { settings: SERVER, signal: controller.signal }))
            .rejects.toMatchObject(ABORTED);
        expect(requests()).toEqual([]);
    });

    test('an export says when its synthesis starts', async () => {
        const onSynthesisStart = jest.fn(() => { throw new Error('must not matter'); });
        const { url, entry } = await manager.exportAudioForText('Text.', { settings: SERVER, onSynthesisStart });
        expect(url).toBe('data:Text.');
        expect(onSynthesisStart.mock.calls).toEqual([[entry]]);
    });

    test('ending an export cancels its request at the server, and only while it runs', async () => {
        const cancelled = () => browser.runtime.sendMessage.mock.calls.map(([message]) => message)
            .filter(({ action }) => action === 'CANCEL_FETCH_TTS_AUDIO').map(({ requestId }) => requestId);
        const controller = new AbortController();
        await manager.exportAudioForText('Text.', { settings: SERVER, signal: controller.signal });
        controller.abort();
        expect(cancelled()).toEqual([]);

        const running = new AbortController();
        answer = () => new Promise(() => {});
        const audio = manager.exportAudioForText('Text.', { settings: SERVER, signal: running.signal });
        audio.catch(() => {});
        await settled();
        running.abort();
        expect(cancelled()).toEqual([requests()[1].requestId]);
    });
});
