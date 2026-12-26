/** @jest-environment node */
import { createHash } from 'node:crypto';
import { MediaPipeKokoroProvider } from '../mediapipe-provider.js';

const mockSDK = {
    FilesetResolver: { forAudioTasks: jest.fn(async (path) => ({ path })) },
    TextToSpeech: { createFromOptions: jest.fn() },
};
jest.mock('../runtimes/mediapipe/audio_bundle.mjs', () => mockSDK, { virtual: true });

const mockFetch = jest.fn(async (resource) => 'response for ' + resource);
const model = new Uint8Array(4);
const integrity = 'sha256-' + createHash('sha256').update(model).digest('base64');
const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
let workers;
let engine;

/** Loads mediapipe-worker.js with a "self" of its own, and passes copies of messages. */
class FakeWorker extends EventTarget {
    constructor(url) {
        super();
        this.url = url;
        this.terminate = jest.fn();
        workers.push(this);
        globalThis.self = {
            fetch: mockFetch,
            location: new URL('moz-extension://test/mediapipe-worker.js'),
            addEventListener: (_type, listener) => { this.receive = listener; },
            postMessage: (message) => {
                const data = structuredClone(message);
                this.dispatchEvent(new MessageEvent('message', { data }));
            },
        };
        jest.isolateModules(() => { require('../mediapipe-worker.js'); });
    }

    postMessage(data) {
        void this.receive({ data: structuredClone(data) });
    }
}

function createProvider() {
    const response = {
        headers: new Headers({ 'x-kokoro-integrity': integrity, 'x-kokoro-bytes': '4' }),
        blob: async () => new Blob([model]),
    };
    const provider = new MediaPipeKokoroProvider({
        browserApi: { runtime: { getURL: (path) => 'moz-extension://test/' + path } },
        cacheStorage: { open: async () => ({ match: async () => response }) },
    });
    provider.manifest.assets[0] = { ...provider.manifest.assets[0], bytes: 4, integrity };
    return provider;
}

beforeEach(() => {
    workers = [];
    globalThis.Worker = FakeWorker;
    jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:model');
    jest.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const memory = new Float32Array(100).fill(0.5);
    engine = {
        synthesize: jest.fn(async () => ({
            samples: memory.subarray(10, 20), sampleRateHz: 24000,
            wordTimestamps: [{ word: 'Hello', startChar: 0, endChar: 5, startSec: 0.25, endSec: 0.5 }],
        })),
        cancel: jest.fn(),
        close: jest.fn(),
    };
    mockSDK.TextToSpeech.createFromOptions.mockReset().mockImplementation(async () => engine);
});

afterEach(() => {
    jest.restoreAllMocks();
    delete globalThis.Worker;
    delete globalThis.self;
});

test('speech is generated in the packaged worker', async () => {
    const provider = createProvider();
    const audio = await provider.synthesize('Hello', { voiceId: 'bf_emma', speakingRate: 1.5 });

    expect(workers.map(({ url }) => url)).toEqual(['moz-extension://test/mediapipe-worker.js']);
    expect(mockSDK.TextToSpeech.createFromOptions).toHaveBeenCalledWith(
        { path: 'moz-extension://test/runtimes/mediapipe/wasm' },
        expect.objectContaining({ baseOptions: { modelAssetBuffer: model, delegate: 'CPU' } }));
    expect(engine.synthesize).toHaveBeenCalledWith('Hello', { voiceId: 'bf_emma', speakingRate: 1.5 });
    expect(audio).toMatchObject({ sampleRateHz: 24000, voiceId: 'bf_emma' });
    expect(audio.samples).toHaveLength(10);
    expect(audio.samples.buffer.byteLength).toBe(40); // Not the whole memory of the engine.
    expect(audio.words).toEqual([{ word: 'Hello', start: 0.25 }]);
});

test('speech without word times is played as before', async () => {
    engine.synthesize.mockResolvedValue({ samples: new Float32Array(10).fill(0.5), sampleRateHz: 24000 });
    const audio = await createProvider().synthesize('Hello');
    expect(audio.samples).toHaveLength(10);
    expect(audio.words).toEqual([]);
});

test('the SDK can fetch packaged files, but cannot send usage data', async () => {
    mockFetch.mockClear();
    await createProvider().synthesize('Hello');

    const packaged = 'moz-extension://test/runtimes/mediapipe/wasm/audio_wasm_internal.wasm';
    await expect(globalThis.self.fetch(packaged)).resolves.toBe('response for ' + packaged);
    await expect(globalThis.self.fetch('https://odml.pa.googleapis.com/v1/log', { method: 'POST' }))
        .rejects.toThrow('packaged files');
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([packaged]);
});

test('one worker is used until the engine is closed', async () => {
    const provider = createProvider();
    await provider.synthesize('One');
    await provider.synthesize('Two');
    await provider.cancel();
    expect(engine.cancel).toHaveBeenCalledTimes(1);
    expect(workers).toHaveLength(1);
    expect(workers[0].terminate).not.toHaveBeenCalled();

    await provider.close();
    expect(engine.close).toHaveBeenCalledTimes(1);
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
    await provider.synthesize('Three');
    expect(workers).toHaveLength(2);
});

test('an error of the engine is reported, and the next sentence works', async () => {
    const provider = createProvider();
    engine.synthesize.mockRejectedValueOnce(new Error('No such voice'));
    await expect(provider.synthesize('One')).rejects.toThrow('No such voice');
    await expect(provider.synthesize('Two')).resolves.toMatchObject({ sampleRateHz: 24000 });
});

test('a worker whose engine cannot start is ended, and the next call tries again', async () => {
    const provider = createProvider();
    mockSDK.TextToSpeech.createFromOptions.mockRejectedValueOnce(new Error('Out of memory'));
    await expect(provider.synthesize('One')).rejects.toThrow('Out of memory');
    expect(workers[0].terminate).toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:model');
    await provider.synthesize('One');
    expect(workers).toHaveLength(2);
});

test('a worker that fails does not leave the player waiting', async () => {
    const provider = createProvider();
    await provider.initialize();
    engine.synthesize.mockReturnValueOnce(new Promise(() => {}));
    const speech = provider.synthesize('One');
    await settle();
    workers[0].dispatchEvent(Object.assign(new Event('error'), { message: 'crashed' }));
    await expect(speech).rejects.toThrow('MediaPipe worker failed: crashed');
    await expect(provider.synthesize('Two')).resolves.toMatchObject({ sampleRateHz: 24000 });
    expect(workers).toHaveLength(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
});

test('an engine whose worker has failed can be closed', async () => {
    const provider = createProvider();
    await provider.initialize();
    workers[0].dispatchEvent(new Event('error'));
    await expect(provider.close()).resolves.toBeUndefined();
    expect(engine.close).not.toHaveBeenCalled();
});
