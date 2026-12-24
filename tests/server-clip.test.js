/**
 * @jest-environment jsdom
 */
import {
    canPlayWhileArriving, playWhileArriving, receiveClip, ServerClip,
} from '../server-clip.js';

const flush = () => new Promise((resolve) => { setTimeout(resolve, 0); });

class FakeBuffer extends EventTarget {
    appended = [];
    appendBuffer(chunk) {
        this.appended.push([...chunk]);
    }
    finish(type = 'updateend') {
        this.dispatchEvent(new Event(type));
        return flush();
    }
}

class FakeMediaSource extends EventTarget {
    static isTypeSupported = jest.fn(() => true);
    static last;
    readyState = 'closed';
    endOfStream = jest.fn(() => { this.readyState = 'ended'; });
    constructor() {
        super();
        FakeMediaSource.last = this;
    }
    addSourceBuffer(type) {
        this.type = type;
        this.buffer = new FakeBuffer();
        return this.buffer;
    }
    open() {
        this.readyState = 'open';
        this.dispatchEvent(new Event('sourceopen'));
        return flush();
    }
}

beforeEach(() => {
    global.MediaSource = FakeMediaSource;
    FakeMediaSource.isTypeSupported.mockReturnValue(true);
    global.browser = { runtime: { connect: jest.fn() } };
    URL.createObjectURL = jest.fn(() => 'blob:arriving');
    URL.revokeObjectURL = jest.fn();
});

afterEach(() => {
    delete global.MediaSource;
});

describe('canPlayWhileArriving', () => {
    test('needs MediaSource, MP3 support in it, and ports', () => {
        expect(canPlayWhileArriving()).toBe(true);
        FakeMediaSource.isTypeSupported.mockReturnValue(false);
        expect(canPlayWhileArriving()).toBe(false);
        FakeMediaSource.isTypeSupported.mockReturnValue(true);
        delete browser.runtime.connect;
        expect(canPlayWhileArriving()).toBe(false);
        delete global.MediaSource;
        expect(canPlayWhileArriving()).toBe(false);
    });
});

describe('ServerClip', () => {
    test('gives every reader all pieces, also those that arrive later', async () => {
        const clip = new ServerClip();
        clip.add(Uint8Array.of(1, 2));
        const later = [clip.chunk(1), clip.chunk(1)];
        clip.add(Uint8Array.of(3));
        clip.complete();
        await clip.completed;
        expect(await clip.chunk(0)).toEqual(Uint8Array.of(1, 2));
        expect(await Promise.all(later)).toEqual([Uint8Array.of(3), Uint8Array.of(3)]);
        expect(await clip.chunk(2)).toBeNull();
        expect(clip.bytes).toBe(3);
        expect(clip.toBlob()).toMatchObject({ size: 3, type: 'audio/mpeg' });
    });

    test('a failure reaches readers after the pieces that did arrive', async () => {
        const clip = new ServerClip();
        clip.add(Uint8Array.of(1));
        const missing = clip.chunk(1);
        clip.fail(new Error('connection lost'));
        await expect(missing).rejects.toThrow('connection lost');
        expect(await clip.chunk(0)).toEqual(Uint8Array.of(1));
        await clip.completed;
    });
});

test('receiveClip decodes each piece and then asks for the next one', () => {
    const port = {
        onMessage: { addListener: jest.fn() }, postMessage: jest.fn(), disconnect: jest.fn(),
    };
    browser.runtime.connect.mockReturnValue(port);
    const clip = new ServerClip();
    const close = receiveClip('7', clip);
    expect(browser.runtime.connect).toHaveBeenCalledWith({ name: 'kokoro-clip:7' });
    expect(port.postMessage).not.toHaveBeenCalled();
    port.onMessage.addListener.mock.calls[0][0]({ chunk: btoa('\x00\xff') });
    expect(clip.chunks).toEqual([Uint8Array.of(0, 255)]);
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    close();
    expect(port.disconnect).toHaveBeenCalled();
});

describe('playWhileArriving', () => {
    test('appends one piece at a time, and ends the stream after the last', async () => {
        const clip = new ServerClip();
        const playing = playWhileArriving(clip);
        expect(playing.url).toBe('blob:arriving');
        const source = FakeMediaSource.last;
        clip.add(Uint8Array.of(1));
        clip.add(Uint8Array.of(2));
        await source.open();
        expect(source.buffer.appended).toEqual([[1]]);
        await source.buffer.finish();
        expect(source.buffer.appended).toEqual([[1], [2]]);
        await source.buffer.finish();
        expect(source.endOfStream).not.toHaveBeenCalled();
        clip.complete();
        await flush();
        expect(source.endOfStream).toHaveBeenCalledTimes(1);
        expect(clip.times.appended).toBeGreaterThanOrEqual(clip.times.received);
    });

    test('puts the MP3 frames in an MP4 where only that can be played (Firefox)', async () => {
        FakeMediaSource.isTypeSupported.mockImplementation((type) => type.startsWith('audio/mp4'));
        const clip = new ServerClip();
        playWhileArriving(clip);
        const source = FakeMediaSource.last;
        const frame = new Uint8Array(192);
        frame.set([0xff, 0xf3, 0x84, 0xc4]);
        clip.add(frame.slice(0, 100)); // not one whole frame: nothing to append
        clip.add(frame.slice(100));
        await source.open();
        expect(source.type).toBe('audio/mp4; codecs="mp3"');
        expect(source.buffer.appended).toHaveLength(1);
        expect(String.fromCharCode(...source.buffer.appended[0].slice(4, 8))).toBe('ftyp');
        expect(clip.toBlob()).toMatchObject({ size: 192, type: 'audio/mpeg' });
    });

    test('reports a response without any audio frame', async () => {
        FakeMediaSource.isTypeSupported.mockImplementation((type) => type.startsWith('audio/mp4'));
        const clip = new ServerClip();
        const playing = playWhileArriving(clip);
        clip.add(Uint8Array.of(0x54, 0x41, 0x47));
        clip.complete();
        await FakeMediaSource.last.open();
        expect(await Promise.race([playing.failed, flush()])).toBeInstanceOf(Error);
        expect(FakeMediaSource.last.endOfStream).not.toHaveBeenCalled();
    });

    test('running out while it waits for a piece also holds back that piece', async () => {
        const clip = new ServerClip();
        const playing = playWhileArriving(clip);
        const source = FakeMediaSource.last;
        clip.add(Uint8Array.of(1));
        await source.open();
        await source.buffer.finish(); // now it waits for the second piece
        playing.waitForRest();
        clip.add(Uint8Array.of(2));
        await flush();
        expect(source.buffer.appended).toEqual([[1]]);
        clip.complete();
        await flush();
        expect(source.buffer.appended).toEqual([[1], [2]]);
    });

    test('after running out it waits for everything before it goes on', async () => {
        const clip = new ServerClip();
        const playing = playWhileArriving(clip);
        const source = FakeMediaSource.last;
        clip.add(Uint8Array.of(1));
        await source.open();
        playing.waitForRest();
        await source.buffer.finish();
        clip.add(Uint8Array.of(2));
        await flush();
        expect(source.buffer.appended).toEqual([[1]]);
        clip.complete();
        await flush();
        expect(source.buffer.appended).toEqual([[1], [2]]);
    });

    test.each([
        ['a piece that cannot be decoded', (clip, source) => source.buffer.finish('error')],
        ['a connection that breaks', async (clip, source) => {
            await source.buffer.finish();
            clip.fail(new Error('lost'));
        }],
        ['an error of the audio element', (clip, source, playing) => playing.fail(new Error('x'))],
    ])('reports %s', async (_, breakIt) => {
        const clip = new ServerClip();
        const playing = playWhileArriving(clip);
        clip.add(Uint8Array.of(1));
        await FakeMediaSource.last.open();
        await breakIt(clip, FakeMediaSource.last, playing);
        expect(await playing.failed).toBeInstanceOf(Error);
    });

    test('a released clip appends nothing more and reports nothing', async () => {
        const clip = new ServerClip();
        const playing = playWhileArriving(clip);
        const failed = jest.fn();
        playing.failed.then(failed);
        const source = FakeMediaSource.last;
        clip.add(Uint8Array.of(1));
        await source.open();
        playing.release();
        playing.release();
        await source.buffer.finish();
        clip.add(Uint8Array.of(2));
        clip.fail(new Error('aborted'));
        playing.fail(new Error('late'));
        await flush();
        expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
        expect(source.buffer.appended).toEqual([[1]]);
        expect(source.endOfStream).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
    });
});
