/** Saved audio as one small Opus file with chapter marks (#442). */
import { TextDecoder, TextEncoder } from 'node:util';
import { canEncodeOpus, createOpusFile, oggOpusFile } from '../ogg-opus.js';
import { EXPORT_SCOPE, findChapterMarks, runScopedAudioExport } from '../audio-export.js';
import { encodePcm16Wav } from '../pcm-wav.js';

// jsdom has neither of them.
global.TextEncoder = TextEncoder;
global.TextDecoder = TextDecoder;

const text = (bytes) => new TextDecoder().decode(bytes);

/** Bit by bit, as RFC 3533 describes it. */
function slowChecksum(bytes) {
    let crc = 0n;
    for (const byte of bytes) {
        for (let bit = 7; bit >= 0; bit--) {
            const isSet = (crc >> 31n) ^ BigInt(byte >> bit & 1);
            crc = (crc << 1n & 0xffffffffn) ^ (isSet ? 0x04c11db7n : 0n);
        }
    }
    return Number(crc);
}

/** Checks each page, and gives the packets and the granule positions. */
function readOgg(bytes) {
    const packets = [];
    const pages = [];
    let unfinished = [];
    for (let at = 0; at < bytes.length;) {
        const view = new DataView(bytes.buffer, bytes.byteOffset + at);
        expect(text(bytes.subarray(at, at + 4))).toBe('OggS');
        const flags = view.getUint8(5);
        const segments = [...bytes.subarray(at + 27, at + 27 + view.getUint8(26))];
        const end = at + 27 + segments.length + segments.reduce((sum, length) => sum + length, 0);
        const page = bytes.slice(at, end);
        page.fill(0, 22, 26);
        expect(view.getUint32(22, true)).toBe(slowChecksum(page));
        expect(view.getUint32(18, true)).toBe(pages.length);
        expect(Boolean(flags & 1)).toBe(unfinished.length > 0);
        pages.push({ granule: Number(view.getBigInt64(6, true)), flags, count: 0 });
        let position = at + 27 + segments.length;
        for (const length of segments) {
            unfinished.push(...bytes.subarray(position, position + length));
            position += length;
            if (length === 255) continue;
            packets.push(Uint8Array.from(unfinished));
            pages.at(-1).count++;
            unfinished = [];
        }
        at = end;
    }
    expect(unfinished).toEqual([]);
    return { packets, pages };
}

function readComments(packet) {
    expect(text(packet.subarray(0, 8))).toBe('OpusTags');
    const view = new DataView(packet.buffer);
    const strings = [];
    let at = 8;
    const string = () => {
        const length = view.getUint32(at, true);
        strings.push(text(packet.subarray(at + 4, at + 4 + length)));
        at += 4 + length;
    };
    string();
    const count = view.getUint32(at, true);
    at += 4;
    for (let i = 0; i < count; i++) string();
    expect(at).toBe(packet.length);
    return strings.slice(1);
}

const joined = (parts) => Uint8Array.from(parts.flatMap((part) => [...part]));

test('the container has every packet, the length and the chapters', () => {
    // Also packets that end exactly at a segment, and too long ones for 50 in a page.
    const packets = Array.from({ length: 130 }, (_, i) => new Uint8Array([255, 1275, 7][i % 3]).fill(i));
    const { packets: [head, tags, ...audio], pages } = readOgg(joined(oggOpusFile({
        packets, seconds: 2.59, inputRateHz: 24000, title: 'Two\nlines',
        chapters: [{ title: 'Início', seconds: 0 }, { title: 'Ch. 2', seconds: 3725.0456 }],
    })));
    expect([...head]).toEqual([...Buffer.from('OpusHead'), 1, 1, 0x38, 1, 0xc0, 0x5d, 0, 0, 0, 0, 0]);
    expect(readComments(tags)).toEqual(['TITLE=Two lines', 'CHAPTER001=00:00:00.000', 'CHAPTER001NAME=Início',
        'CHAPTER002=01:02:05.046', 'CHAPTER002NAME=Ch. 2']);
    expect(audio).toEqual(packets);
    expect(pages.map(({ flags }) => flags & 6)).toEqual([2, ...new Array(pages.length - 2).fill(0), 4]);
    let ended = 0;
    for (const { granule, count } of pages.slice(2, -1)) {
        expect(count).toBeLessThanOrEqual(50);
        ended += count;
        expect(granule).toBe(ended * 960);
    }
    expect(pages.at(-1).granule).toBe(312 + 2.59 * 48000); // without the silence at the end
});

test('hundreds of chapters continue on more pages', () => {
    const chapters = Array.from({ length: 500 }, (_, i) => ({ title: '章'.repeat(300), seconds: i }));
    const { packets, pages } = readOgg(joined(oggOpusFile({
        packets: [new Uint8Array(10)], seconds: 0.01, inputRateHz: 24000, title: 'T', chapters,
    })));
    expect(packets).toHaveLength(3);
    expect(readComments(packets[1]).at(-1)).toBe('CHAPTER500NAME=' + '章'.repeat(200));
    expect(pages.length).toBeGreaterThan(4);
    expect(pages[1].granule).toBe(-1); // no packet ends here
});

test('chapters are those of the document, otherwise the headings', () => {
    const heading = (blockIndex, sourceText) => ({ text: 'spoken', sourceText, blockIndex, isHeading: true });
    const sentences = [heading(1, 'Part 3 kg.'), heading(1, 'More'), { text: 'A', blockIndex: 2 },
        heading(3, 'Next'), heading(4, 'Below it')];
    const indices = [0, 1, 2, 3, 4];
    expect(findChapterMarks({ sentences, indices })).toEqual([{ index: 0, title: 'Part 3 kg. More' },
        { index: 3, title: 'Next' }, { index: 4, title: 'Below it' }]);
    expect(findChapterMarks({ sentences, indices: [2, 3] })).toEqual([{ index: 3, title: 'Next' }]);
    sentences[0].chapterTitle = 'The only one';
    expect(findChapterMarks({ sentences, indices })).toHaveLength(3);
    sentences[2].chapterTitle = 'Two';
    expect(findChapterMarks({ sentences, indices }))
        .toEqual([{ index: 0, title: 'The only one' }, { index: 2, title: 'Two' }]);
});

describe('with an encoder', () => {
    let encoder;
    let frames;

    beforeEach(() => {
        frames = [];
        global.AudioData = class {
            constructor(options) { Object.assign(this, options); }
            close() { this.isClosed = true; }
        };
        global.AudioEncoder = class {
            constructor(callbacks) { Object.assign(this, callbacks); this.state = 'unconfigured'; encoder = this; }
            configure(config) { this.config = config; this.state = 'configured'; }
            encode(audio) { frames.push({ timestamp: audio.timestamp, samples: [...audio.data] }); }
            async flush() {
                const bytes = Uint8Array.of(1, 2, 3);
                const samples = frames.reduce((sum, frame) => sum + frame.samples.length, 0);
                for (let at = 0; at < samples + 480; at += 480) { // and the silence that fills it up
                    this.output({ byteLength: 3, copyTo: (target) => target.set(bytes) });
                }
            }
            close() { this.state = 'closed'; }
        };
    });
    afterEach(() => {
        delete global.AudioData;
        delete global.AudioEncoder;
    });

    const wav = (samples) => encodePcm16Wav(new Float32Array(samples).fill(0.5), 24000).buffer;
    const save = async (options) => {
        const files = [];
        const run = runScopedAudioExport({
            scope: EXPORT_SCOPE.ARTICLE, currentIndex: 0, backend: 'onnx', title: 'My text', isSmallFile: true,
            fetchAudioBytes: async () => ({ bytes: wav(24000) }),
            downloadFile: async (file) => { files.push(file); }, ...options,
        });
        await run;
        const { filename, blob } = files[0];
        const bytes = await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(new Uint8Array(reader.result));
            reader.readAsArrayBuffer(blob);
        });
        const { packets, pages } = readOgg(bytes);
        return { count: files.length, filename, type: blob.type, comments: readComments(packets[1]), end: pages.at(-1).granule };
    };

    test('one file is encoded with pauses, and a chapter begins after the pause', async () => {
        const sentences = [{ text: 'Intro' }, { text: 'Can\'t be read', isHeading: true, blockIndex: 1 },
            { text: 'One', isHeading: true, blockIndex: 2 }, { text: 'B', blockIndex: 3 }];
        const file = await save({
            sentences, pauseAfterMs: (index) => (index === 3 ? 0 : 500),
            fetchAudioBytes: async (index) => (index === 1 ? null : { bytes: wav(24000) }),
        });
        expect(file).toEqual({
            count: 1, filename: 'My text-article.opus', type: 'audio/ogg', end: 312 + 4 * 48000,
            // Nothing was read for the first heading, so only the second one is there.
            comments: ['TITLE=My text', 'CHAPTER001=00:00:01.500', 'CHAPTER001NAME=One'],
        });
        expect(frames.map(({ timestamp, samples }) => [timestamp, samples.length, samples[0] > 0])).toEqual([
            [0, 24000, true], [1e6, 12000, false], [1.5e6, 24000, true], [2.5e6, 12000, false], [3e6, 24000, true]]);
        expect(encoder.config).toMatchObject({ codec: 'opus', sampleRate: 24000, numberOfChannels: 1 });
        expect(encoder.state).toBe('closed');
    });

    test('it can be longer than a WAV file', async () => {
        const sentences = [{ text: 'A' }, { text: 'B' }];
        await expect(save({ sentences, maxPcmSamples: 30000 })).rejects.toThrow(/too long/);
        expect(encoder.state).toBe('closed');
        const { EXPORT_LIMITS } = require('../audio-export.js');
        expect(EXPORT_LIMITS.MAX_SMALL_FILE_SAMPLES).toBeGreaterThan(EXPORT_LIMITS.MAX_PCM_SAMPLES);
    });

    test('cancelling and a failed encoder save nothing', async () => {
        const controller = new AbortController();
        const downloadFile = jest.fn();
        const sentences = [{ text: 'A' }, { text: 'B' }];
        await expect(save({
            sentences, downloadFile, signal: controller.signal,
            fetchAudioBytes: async (index) => {
                if (index === 1) controller.abort();
                return { bytes: wav(480) };
            },
        })).rejects.toMatchObject({ name: 'AbortError' });
        expect(encoder.state).toBe('closed');
        await expect(save({
            sentences, downloadFile,
            fetchAudioBytes: async (index) => {
                if (index === 1) encoder.error(new Error('Encoding failed'));
                return { bytes: wav(480) };
            },
        })).rejects.toThrow('Encoding failed');
        expect(downloadFile).not.toHaveBeenCalled();
    });

    test('audio with another rate is refused', () => {
        const file = createOpusFile();
        file.close(); // nothing to close yet
        file.add(new Int16Array(10), 24000);
        expect(() => file.add(new Int16Array(10), 22050)).toThrow(/sample rate/);
    });

    test('it is offered only where the browser can encode', () => {
        expect(canEncodeOpus()).toBe(true);
        delete global.AudioEncoder;
        expect(canEncodeOpus()).toBe(false);
    });
});
