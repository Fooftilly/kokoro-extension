import { Mp3ToMp4 } from '../mp3-to-mp4.js';

/** A Layer III frame with this header, filled with a byte that shows which one it is. */
function frame(header, length, fill) {
    const bytes = new Uint8Array(length).fill(fill);
    bytes.set(header);
    return bytes;
}
// MPEG 2, 64 kbit/s, 24 kHz, mono: what Kokoro servers send.
const kokoroFrame = (fill) => frame([0xff, 0xf3, 0x84, 0xc4], 192, fill);
const text = (string) => Uint8Array.from(string, (char) => char.charCodeAt(0));
const concat = (...parts) => Uint8Array.from(parts.flatMap((part) => [...part]));

/** The boxes of an MP4, as [type, content]. */
function boxes(bytes) {
    const result = [];
    for (let position = 0; position < bytes.length;) {
        const length = new DataView(bytes.buffer, bytes.byteOffset + position).getUint32(0);
        result.push([String.fromCharCode(...bytes.subarray(position + 4, position + 8)),
            bytes.subarray(position + 8, position + length)]);
        position += length;
    }
    return result;
}
const find = (bytes, ...types) => types.reduce(
    (content, type) => boxes(content).find(([name]) => name === type)[1], bytes);
const numbers = (bytes) => Array.from({ length: bytes.length / 4 },
    (_, i) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(i * 4));

test('writes the start of the file once, and then one fragment for each piece', () => {
    const packer = new Mp3ToMp4();
    const first = packer.add(concat(kokoroFrame(1), kokoroFrame(2)));
    const second = packer.add(kokoroFrame(3));
    expect(boxes(first).map(([type]) => type)).toEqual(['ftyp', 'moov', 'moof', 'mdat']);
    expect(boxes(second).map(([type]) => type)).toEqual(['moof', 'mdat']);
    expect(find(first, 'mdat')).toEqual(concat(kokoroFrame(1), kokoroFrame(2)));
    expect(find(second, 'mdat')).toEqual(kokoroFrame(3));

    // The second fragment begins after two frames of 576 samples.
    expect(numbers(find(second, 'moof', 'mfhd'))).toEqual([0, 2]);
    expect(numbers(find(second, 'moof', 'traf', 'tfdt'))).toEqual([0, 1152]);
    const moofLength = find(first, 'moof').length + 8;
    expect(numbers(find(first, 'moof', 'traf', 'trun')))
        .toEqual([0x201, 2, moofLength + 8, 192, 192]);
});

test.each([
    ['MPEG 1, 128 kbit/s, 44.1 kHz, stereo', [0xff, 0xfb, 0x90, 0x04], 417, 44100, 1152, 2],
    ['the same with a padding byte', [0xff, 0xfb, 0x92, 0x04], 418, 44100, 1152, 2],
    ['MPEG 2, 64 kbit/s, 24 kHz, mono', [0xff, 0xf3, 0x84, 0xc4], 192, 24000, 576, 1],
    ['MPEG 2.5, 32 kbit/s, 11.025 kHz, mono', [0xff, 0xe3, 0x40, 0xc4], 208, 11025, 576, 1],
])('understands %s', (_, header, length, sampleRate, samples, channels) => {
    const packer = new Mp3ToMp4();
    const mp4 = packer.add(concat(frame(header, length, 1), frame(header, length, 2)));
    expect(find(mp4, 'mdat')).toHaveLength(2 * length);
    expect(numbers(find(mp4, 'moov', 'trak', 'mdia', 'mdhd'))[3]).toBe(sampleRate);
    expect(numbers(find(mp4, 'moov', 'mvex', 'trex'))[3]).toBe(samples);
    const [[type, entry]] = boxes(find(mp4, 'moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd').subarray(8));
    expect(type).toBe('.mp3');
    expect(entry[17]).toBe(channels);
    expect(entry[24] * 256 + entry[25]).toBe(sampleRate);
});

test('keeps the start of a frame until the rest of it arrives', () => {
    const packer = new Mp3ToMp4();
    const audio = concat(kokoroFrame(1), kokoroFrame(2));
    expect(packer.add(audio.subarray(0, 3))).toBeNull();
    expect(packer.add(audio.subarray(3, 191))).toBeNull();
    expect(find(packer.add(audio.subarray(191, 300)), 'mdat')).toEqual(kokoroFrame(1));
    expect(find(packer.add(audio.subarray(300)), 'mdat')).toEqual(kokoroFrame(2));
});

test('leaves out tags and the frame that only describes the file', () => {
    const id3 = concat(text('ID3'), [4, 0, 0, 0, 0, 1, 2], new Uint8Array(130)); // 1 * 128 + 2
    const info = kokoroFrame(0);
    info.set(text('Xing'), 13);
    const end = concat(text('TAG'), new Uint8Array(125));
    const mp4 = new Mp3ToMp4().add(concat(id3, info, kokoroFrame(1), end));
    expect(find(mp4, 'mdat')).toEqual(kokoroFrame(1));
});

test.each([
    ['other data', [text('RIFF....WAVEfmt ')]],
    ['a bitrate that is not given', [frame([0xff, 0xf3, 0x04, 0xc4], 192, 1)]],
    ['another layer', [frame([0xff, 0xf5, 0x84, 0xc4], 192, 1)]],
    ['data after a frame', [kokoroFrame(1), text('something else')]],
    ['another sample rate', [kokoroFrame(1), frame([0xff, 0xfb, 0x90, 0x04], 417, 1)]],
])('refuses %s', (_, parts) => {
    expect(() => new Mp3ToMp4().add(concat(...parts))).toThrow();
});
