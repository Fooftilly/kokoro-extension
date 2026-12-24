/**
 * Puts arriving MP3 frames into a fragmented MP4 (#209). Firefox can play MP3 while
 * it arrives only that way. The frames are copied as they are, nothing is decoded.
 */

const BITRATES = { // kbit/s of Layer III, by the four bits in the frame header
    1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES = [44100, 48000, 32000]; // MPEG 1; MPEG 2 has half, MPEG 2.5 a quarter
const HEADER_BYTES = 4;
const ID3_HEADER_BYTES = 10;

const text = (string) => Uint8Array.from(string, (char) => char.charCodeAt(0));
const startsWith = (bytes, string) => text(string).every((byte, i) => bytes[i] === byte);
const u16 = (value) => [value >>> 8 & 255, value & 255];
const u32 = (value) => [...u16(value >>> 16), ...u16(value & 0xffff)];
const zeros = (count) => new Uint8Array(count);

function join(parts) {
    const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let position = 0;
    for (const part of parts) {
        result.set(part, position);
        position += part.length;
    }
    return result;
}

function box(type, ...parts) {
    const content = join(parts);
    return join([u32(8 + content.length), text(type), content]);
}

/** What the four header bytes say, or null if this is no Layer III frame. */
function readFrameHeader([sync, version, format, mode]) {
    if (sync !== 0xff || (version & 0xe6) !== 0xe2) return null;
    const versionBits = version >> 3 & 3; // 3: MPEG 1, 2: MPEG 2, 0: MPEG 2.5
    const bitrate = BITRATES[versionBits === 3 ? 1 : 2][format >> 4];
    const baseRate = SAMPLE_RATES[format >> 2 & 3];
    if (versionBits === 1 || !bitrate || !baseRate) return null;
    const isMpeg1 = versionBits === 3;
    const sampleRate = baseRate / { 3: 1, 2: 2, 0: 4 }[versionBits];
    const channels = mode >> 6 === 3 ? 1 : 2;
    const samples = isMpeg1 ? 1152 : 576;
    const sideInfoBytes = isMpeg1 ? { 1: 17, 2: 32 }[channels] : { 1: 9, 2: 17 }[channels];
    return {
        sampleRate, channels, samples,
        infoPosition: HEADER_BYTES + sideInfoBytes,
        bytes: Math.floor(samples / 8 * bitrate * 1000 / sampleRate) + (format >> 1 & 1),
    };
}

/** Encoders may begin with a silent frame that only describes the file. */
function isInfoFrame(frame, { infoPosition }) {
    const info = frame.subarray(infoPosition);
    return startsWith(info, 'Xing') || startsWith(info, 'Info');
}

const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32);

/** The start of the file: one audio track, whose length is not known yet. */
function fileStart({ sampleRate, channels, samples }) {
    const sampleEntry = box('.mp3', zeros(6), u16(1), zeros(8), u16(channels), u16(16), zeros(4),
        u16(sampleRate), zeros(2));
    const sampleTable = box('stbl',
        box('stsd', zeros(4), u32(1), sampleEntry),
        box('stts', zeros(8)), box('stsc', zeros(8)), box('stsz', zeros(12)), box('stco', zeros(8)));
    const media = box('mdia',
        box('mdhd', zeros(12), u32(sampleRate), zeros(4), u16(0x55c4), zeros(2)), // no language
        box('hdlr', zeros(8), text('soun'), zeros(13)),
        box('minf', box('smhd', zeros(8)),
            box('dinf', box('dref', zeros(4), u32(1), box('url ', u32(1)))), sampleTable));
    return join([
        box('ftyp', text('isom'), zeros(4), text('isommp41')),
        box('moov',
            box('mvhd', zeros(12), u32(sampleRate), zeros(4), u32(0x10000), u16(0x100), zeros(10),
                MATRIX, zeros(24), u32(2)),
            box('trak',
                box('tkhd', u32(7), zeros(8), u32(1), zeros(20), u16(0x100), zeros(2), MATRIX, zeros(8)),
                media),
            box('mvex', box('trex', zeros(4), u32(1), u32(1), u32(samples), zeros(8)))),
    ]);
}

function fragment(number, startSample, frames) {
    const movieFragment = (dataOffset) => box('moof',
        box('mfhd', zeros(4), u32(number)),
        box('traf',
            box('tfhd', u32(0x020000), u32(1)), // offsets count from this moof
            box('tfdt', zeros(4), u32(startSample)),
            box('trun', u32(0x000201), u32(frames.length), u32(dataOffset),
                frames.flatMap((frame) => u32(frame.length)))));
    const { length } = movieFragment(0);
    return join([movieFragment(length + 8), box('mdat', ...frames)]);
}

export class Mp3ToMp4 {
    constructor() {
        this.rest = zeros(0); // the start of a frame whose end has not arrived
        this.format = null;
        this.fragments = 0;
        this.samples = 0;
    }

    /** The MP4 bytes for the frames that these bytes complete, or null. */
    add(bytes) {
        this.rest = join([this.rest, bytes]);
        const isFirst = !this.format;
        const frames = this.takeFrames();
        if (!frames.length) return null;
        const result = fragment(++this.fragments, this.samples, frames);
        this.samples += frames.length * this.format.samples;
        return isFirst ? join([fileStart(this.format), result]) : result;
    }

    takeFrames() {
        const frames = [];
        let position = 0;
        while (this.rest.length - position >= ID3_HEADER_BYTES) {
            const bytes = this.rest.subarray(position);
            if (startsWith(bytes, 'TAG')) break; // an ID3v1 tag ends the file
            const tagBytes = startsWith(bytes, 'ID3') ? this.tagLength(bytes) : 0;
            const header = tagBytes ? null : this.readHeader(bytes);
            const length = tagBytes || header.bytes;
            if (bytes.length < length) break;
            position += length;
            if (tagBytes) continue;
            const frame = bytes.subarray(0, length);
            if (isInfoFrame(frame, header)) continue;
            this.format ??= header;
            frames.push(frame);
        }
        this.rest = this.rest.slice(position);
        return frames;
    }

    tagLength(bytes) {
        return ID3_HEADER_BYTES + bytes.subarray(6, 10).reduce((sum, byte) => sum * 128 + (byte & 127), 0);
    }

    readHeader(bytes) {
        const header = readFrameHeader(bytes);
        if (!header) throw new Error('This is not MP3 audio');
        if (this.format && header.sampleRate !== this.format.sampleRate) {
            throw new Error('The sample rate of the audio changes');
        }
        return header;
    }
}
