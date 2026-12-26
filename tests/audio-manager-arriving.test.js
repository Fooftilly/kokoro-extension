/**
 * @jest-environment jsdom
 */
import { AudioManager } from '../audio-manager.js';
import { installImmediateModelLocks } from './helpers/model-locks.js';

jest.mock('../onnx-provider.js', () => ({ OnnxKokoroProvider: jest.fn() }));
jest.mock('../mediapipe-provider.js', () => ({ MediaPipeKokoroProvider: jest.fn() }));

const flush = () => new Promise((resolve) => { setTimeout(resolve, 0); });
let requests;
let manager;

/** The request for a sentence, with what the background does for it. */
function installBackground() {
    requests = [];
    let port;
    browser.runtime.connect = jest.fn(() => {
        port = {
            onMessage: { addListener: (listener) => { port.receive = listener; } },
            postMessage: jest.fn(), disconnect: jest.fn(),
        };
        return port;
    });
    browser.runtime.sendMessage = jest.fn((message) => {
        if (message.action !== 'FETCH_TTS_AUDIO') return Promise.resolve({ success: true });
        const ownPort = port;
        return new Promise((resolve) => {
            requests.push({
                message, port: ownPort, answer: resolve,
                send: (text, words) => ownPort.receive({ chunk: btoa(text), words }),
            });
        });
    });
}

beforeEach(() => {
    global.MediaSource = class extends EventTarget {
        static isTypeSupported = () => true;
    };
    let urls = 0;
    URL.createObjectURL = jest.fn(() => `blob:${++urls}`);
    URL.revokeObjectURL = jest.fn();
    global.browser = {
        storage: { local: { get: jest.fn(async () => ({
            pendingVoice: 'af_heart', pendingApiUrl: 'http://localhost:8880', pendingTtsBackend: 'fastapi',
        })) } },
        runtime: {},
    };
    installBackground();
    installImmediateModelLocks();
    manager = new AudioManager();
    manager.setSentences([{ text: 'One.' }, { text: 'Two.' }]);
});

afterEach(() => {
    delete global.MediaSource;
});

async function arriving() {
    const playback = manager.getPlayback(0);
    await flush();
    requests[0].send('abc');
    return playback;
}

test('gives a clip to play after the first bytes, and the complete one later', async () => {
    const clip = await arriving();
    expect(clip.url).toBe('blob:1');
    requests[0].send('de');
    requests[0].answer({ success: true, sentBytes: 5 });
    expect(await clip.complete).toBe('blob:2');
    expect(URL.createObjectURL.mock.calls[1][0].size).toBe(5);
    expect(requests[0].port.disconnect).toHaveBeenCalled();
    // Again: the complete clip, without another request.
    expect(await manager.getPlayback(0)).toEqual({ url: 'blob:2' });
    expect(requests).toHaveLength(1);
});

test('waits for the complete clip when the background answers with one', async () => {
    const playback = manager.getPlayback(0);
    await flush();
    requests[0].answer({ success: true, dataUrl: 'data:audio/mpeg;base64,AA==' });
    expect(await playback).toEqual({ url: 'data:audio/mpeg;base64,AA==' });
});

test('does not open a port where the browser cannot play in pieces', async () => {
    MediaSource.isTypeSupported = () => false;
    const playback = manager.getPlayback(0);
    await flush();
    requests[0].answer({ success: true, dataUrl: 'data:audio/mpeg;base64,AA==' });
    expect(await playback).toEqual({ url: 'data:audio/mpeg;base64,AA==' });
    expect(browser.runtime.connect).not.toHaveBeenCalled();
});

test.each([
    ['fewer bytes than were sent', { success: true, sentBytes: 9 }, 'did not arrive completely'],
    ['a broken connection', { success: false, error: 'network error' }, 'network error'],
])('%s is an error, and is not kept as a clip', async (_, answer, message) => {
    const clip = await arriving();
    requests[0].answer(answer);
    await expect(clip.complete).rejects.toThrow(message);
    void manager.getPlayback(0).catch(() => {});
    await flush();
    expect(requests).toHaveLength(2);
});

test('playing a complete clip releases the one that still arrived', async () => {
    const complete = await arriving();
    requests[0].answer({ success: true, sentBytes: 3 });
    await complete.complete;
    const playback = manager.getPlayback(1);
    await flush();
    requests[1].send('abc');
    const { url } = await playback;
    await manager.getPlayback(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
});

test('a sentence that nobody waits for any more opens no clip', async () => {
    const complete = await arriving();
    requests[0].answer({ success: true, sentBytes: 3 });
    await complete.complete;
    void manager.getPlayback(1);
    await flush();
    await manager.getPlayback(0); // Previous
    requests[1].send('late');
    await flush();
    expect(manager.arriving).toBeNull();
});

test('clear() stops the request and releases the clip', async () => {
    const clip = await arriving();
    const { requestId } = requests[0].message;
    manager.clear();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(clip.url);
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
        { action: 'CANCEL_FETCH_TTS_AUDIO', requestId });
    requests[0].answer({ success: false, aborted: true, error: 'Aborted' });
    await expect(clip.complete).rejects.toMatchObject({ name: 'AbortError' });
});

describe('word times (#415)', () => {
    const settings = { pendingVoice: 'af_heart', pendingApiUrl: 'http://localhost:8880/v1/', pendingTtsBackend: 'fastapi' };
    const asked = () => requests.map(({ message }) => message.endpoint);
    const NORMAL = 'http://localhost:8880/v1/audio/speech';
    const CAPTIONED = 'http://localhost:8880/dev/captioned_speech';

    beforeEach(() => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        manager.setDefaultSettings(settings);
        manager.wantsWords = true;
    });
    afterEach(() => jest.restoreAllMocks());

    test('come with the pieces of the clip', async () => {
        const playback = manager.getPlayback(0);
        await flush();
        expect(asked()).toEqual([CAPTIONED]);
        expect(requests[0].message).toMatchObject({
            wantsWords: true, payload: { input: 'One.', stream: true, return_timestamps: true },
        });
        requests[0].send('abc', [{ word: 'One', start: 0 }]);
        const clip = await playback;
        expect(manager.spokenWords(0)).toEqual({ words: [{ word: 'One', start: 0 }], isComplete: false });
        requests[0].send('de', [{ word: '.', start: 1 }]);
        requests[0].answer({ success: true, sentBytes: 5 });
        await clip.complete;
        expect(manager.spokenWords(0)).toEqual({
            words: [{ word: 'One', start: 0 }, { word: '.', start: 1 }], isComplete: true,
        });
        expect(manager.spokenWords(1)).toEqual({ words: [], isComplete: false });
    });

    test('a server without them is asked once, and speaks as usual', async () => {
        const playback = manager.getPlayback(0);
        await flush();
        requests[0].answer({ success: false, error: 'API Error: 404' });
        await flush();
        expect(asked()).toEqual([CAPTIONED, NORMAL]);
        expect(requests[1].message.wantsWords).toBeUndefined();
        expect(requests[1].message.payload.return_timestamps).toBeUndefined();
        requests[1].send('abc');
        const clip = await playback; // still plays while it arrives
        requests[1].answer({ success: true, sentBytes: 3 });
        await clip.complete;
        expect(manager.spokenWords(0).words).toEqual([]);
        void manager.getAudio(1);
        await flush();
        expect(asked()).toEqual([CAPTIONED, NORMAL, NORMAL]);
    });

    test('a server that is down is not taken for one without them', async () => {
        const audio = manager.getAudio(0);
        audio.catch(() => {});
        await flush();
        requests[0].answer({ success: false, error: 'Failed to fetch' });
        await flush();
        requests[1].answer({ success: false, error: 'Failed to fetch' });
        await expect(audio).rejects.toThrow(/Connection failed/);
        void manager.getAudio(0);
        await flush();
        expect(asked().at(-1)).toBe(CAPTIONED);
    });

    test('a clip that breaks off is an error, and a cancelled one is not asked for again', async () => {
        const audio = manager.getAudio(0);
        audio.catch(() => {});
        await flush();
        requests[0].send('abc', []);
        requests[0].answer({ success: false, error: 'connection lost' });
        await expect(audio).rejects.toThrow('connection lost');
        const next = manager.getAudio(1);
        next.catch(() => {});
        await flush();
        requests[1].answer({ success: false, aborted: true });
        await expect(next).rejects.toMatchObject({ name: 'AbortError' });
        expect(asked()).toEqual([CAPTIONED, CAPTIONED]);
    });

    test('an answer without any word times counts as a server without them', async () => {
        const audio = manager.getAudio(0);
        await flush();
        requests[0].answer({ success: true, dataUrl: 'data:audio/mpeg;base64,AAA=', words: [] });
        await audio;
        void manager.getAudio(1);
        await flush();
        expect(asked()).toEqual([CAPTIONED, NORMAL]);
    });

    test.each([
        ['the setting is off', {}, false],
        ['the voice is Japanese', { pendingVoice: 'jf_alpha' }, true],
        ['the voice is Chinese', { pendingVoice: 'zf_xiaobei(1)+af_heart(1)' }, true],
        ['the address is unusual', { pendingApiUrl: 'http://localhost:8880/tts/' }, true],
    ])('are not asked for if %s', async (_, changes, wantsWords) => {
        manager.wantsWords = wantsWords;
        manager.setDefaultSettings({ ...settings, ...changes });
        void manager.getAudio(0);
        await flush();
        expect(asked()).toEqual([expect.stringMatching(/\/audio\/speech$/)]);
        expect(requests[0].message).not.toHaveProperty('wantsWords');
    });

    test('are not asked for to save audio', async () => {
        void manager.exportAudioForText('Save this.');
        await flush();
        expect(asked()).toEqual([NORMAL]);
    });
});
