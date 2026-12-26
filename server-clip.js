/**
 * Server audio that plays while it still arrives (#209). The background makes the
 * request and passes the bytes on through a port, one piece at a time. The player
 * appends them to a MediaSource, and also keeps them, as the complete clip is
 * needed for Previous, Repeat and Save.
 */

import { Mp3ToMp4 } from './mp3-to-mp4.js';

/** background.js knows the port by this name. */
export const CLIP_PORT_PREFIX = 'kokoro-clip:';
/** What Kokoro-FastAPI sends for the requested "mp3". */
const MIME_TYPE = 'audio/mpeg';

/** What MediaSource may take: the pieces as they are (Chrome), or in an MP4 (Firefox). */
const SOURCE_TYPES = [
    { type: MIME_TYPE, createPacker: () => ({ add: (chunk) => chunk }) },
    { type: 'audio/mp4; codecs="mp3"', createPacker: () => new Mp3ToMp4() },
];

function findSourceType() {
    return typeof MediaSource === 'undefined' ? undefined :
        SOURCE_TYPES.find(({ type }) => MediaSource.isTypeSupported(type));
}

export function canPlayWhileArriving() {
    return Boolean(findSourceType()) && typeof browser.runtime.connect === 'function';
}

/** The pieces of one clip, for any number of readers. */
export class ServerClip {
    constructor() {
        this.chunks = [];
        this.words = []; // { word, start }, if they were asked for (#415)
        this.bytes = 0;
        this.isComplete = false;
        this.error = null;
        this.waiting = [];
        this.times = {}; // performance.now(): requested, received, appended
        this.started = new Promise((resolve) => { this.start = resolve; });
        this.completed = new Promise((resolve) => { this.end = resolve; }); // or failed
    }

    add(chunk, words = []) {
        this.words.push(...words);
        this.times.received ??= performance.now();
        this.chunks.push(chunk);
        this.bytes += chunk.byteLength;
        this.start();
        this.wake();
    }

    complete() {
        this.isComplete = true;
        this.end();
        this.wake();
    }

    fail(error) {
        this.error = error;
        this.end();
        this.wake();
    }

    wake() {
        for (const resolve of this.waiting.splice(0)) resolve();
    }

    /** Piece number `index`, or null after the last one. */
    async chunk(index) {
        while (index >= this.chunks.length) {
            if (this.error) throw this.error;
            if (this.isComplete) return null;
            await new Promise((resolve) => { this.waiting.push(resolve); });
        }
        return this.chunks[index];
    }

    toBlob() {
        return new Blob(this.chunks, { type: MIME_TYPE });
    }
}

/** Fill `clip` with what the background receives for this request. Returns close(). */
export function receiveClip(requestId, clip) {
    clip.times.requested = performance.now();
    const port = browser.runtime.connect({ name: CLIP_PORT_PREFIX + requestId });
    port.onMessage.addListener(({ chunk, words }) => {
        clip.add(Uint8Array.from(atob(chunk), (char) => char.charCodeAt(0)), words);
        port.postMessage({ received: true }); // the background waits for this
    });
    return () => port.disconnect();
}

function append(buffer, chunk) {
    return new Promise((resolve, reject) => {
        const done = (settle) => () => {
            buffer.removeEventListener('updateend', onEnd);
            buffer.removeEventListener('error', onError);
            settle(new Error('The browser cannot play this audio in pieces'));
        };
        const onEnd = done(resolve);
        const onError = done(reject);
        buffer.addEventListener('updateend', onEnd);
        buffer.addEventListener('error', onError);
        buffer.appendBuffer(chunk);
    });
}

/**
 * A URL for the audio element. `failed` resolves if the clip cannot be played this
 * way, or stops arriving; then the complete clip, or its error, is what counts.
 */
export function playWhileArriving(clip) {
    const source = new MediaSource();
    const url = URL.createObjectURL(source);
    let isReleased = false;
    let hasRunOut = false;
    let fail;
    const failed = new Promise((resolve) => { fail = resolve; });
    const release = () => {
        if (isReleased) return;
        isReleased = true;
        URL.revokeObjectURL(url);
    };
    source.addEventListener('sourceopen', async () => {
        try {
            const { type, createPacker } = findSourceType();
            const buffer = source.addSourceBuffer(type);
            const packer = createPacker();
            for (let index = 0; ; index++) {
                const chunk = await clip.chunk(index);
                if (hasRunOut) await clip.completed;
                if (isReleased) return;
                if (!chunk) break;
                const packed = packer.add(chunk);
                if (!packed) continue; // not one whole frame yet
                await append(buffer, packed);
                clip.times.appended ??= performance.now();
            }
            // Firefox reports nothing when a source ends empty, and the player would wait on.
            if (clip.times.appended === undefined) throw new Error('No audio to play in pieces');
            if (!isReleased && source.readyState === 'open') source.endOfStream();
        } catch (error) {
            if (!isReleased) fail(error);
        }
    }, { once: true });
    return {
        url, failed, release, times: clip.times,
        /** The server is slower than the speech: one gap, not one after every piece. */
        waitForRest: () => { hasRunOut = true; },
        fail: (error) => { if (!isReleased) fail(error); },
    };
}
