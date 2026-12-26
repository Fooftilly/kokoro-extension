/**
 * Saved audio as one small file: Opus in an Ogg container, with chapter marks (#442).
 * The browser encodes, and this module writes the container (RFC 3533 and RFC 7845).
 */

/** Good for speech, and about a twelfth of a WAV file. */
const BITRATE = 32_000;
/** Ogg counts Opus samples at this rate, whatever the audio had. */
const OPUS_RATE_HZ = 48_000;
/** What the encoder adds before the audio, 6.5 ms. Chromium reports it at another rate. */
const PRE_SKIP = 312;
const MAX_SEGMENTS = 255;
/** One second in a page, as RFC 7845 recommends at most. */
const PACKETS_PER_PAGE = 50;
const MAX_CHAPTER_NAME = 200;

const utf8 = (text) => new TextEncoder().encode(text);
const u32 = (value) => [value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
    let crc = index << 24;
    for (let bit = 0; bit < 8; bit++) crc = crc << 1 ^ (crc < 0 ? 0x04c11db7 : 0);
    return crc;
});

function checksum(bytes) {
    let crc = 0;
    for (const byte of bytes) crc = crc << 8 ^ CRC_TABLE[crc >>> 24 ^ byte];
    return crc >>> 0;
}

function join(parts) {
    const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let position = 0;
    for (const part of parts) {
        result.set(part, position);
        position += part.length;
    }
    return result;
}

/** The lengths of the pieces of a packet: the last one is shorter than 255. */
function segmentsOf(packet) {
    return [...new Array(Math.floor(packet.length / 255)).fill(255), packet.length % 255];
}

function oggWriter() {
    const pages = [];
    return {
        /** `granule` is null in a page where no packet ends. */
        addPage(segments, body, { granule = 0, isContinued = false, isLast = false } = {}) {
            const page = new Uint8Array(27 + segments.length + body.length);
            const view = new DataView(page.buffer);
            page.set(utf8('OggS'));
            page[5] = (isContinued ? 1 : 0) | (pages.length === 0 ? 2 : 0) | (isLast ? 4 : 0);
            view.setBigInt64(6, granule === null ? -1n : BigInt(granule), true);
            view.setUint32(14, 1, true); // the only stream in the file
            view.setUint32(18, pages.length, true);
            page[26] = segments.length;
            page.set(segments, 27);
            page.set(body, 27 + segments.length);
            view.setUint32(22, checksum(page), true);
            pages.push(page);
        },
        /** A header has pages of its own, and many chapters need more than one. */
        addHeader(packet) {
            const segments = segmentsOf(packet);
            for (let at = 0; at < segments.length; at += MAX_SEGMENTS) {
                const isEnd = at + MAX_SEGMENTS >= segments.length;
                this.addPage(segments.slice(at, at + MAX_SEGMENTS),
                    packet.subarray(at * 255, (at + MAX_SEGMENTS) * 255),
                    { granule: isEnd ? 0 : null, isContinued: at > 0 });
            }
        },
        pages,
    };
}

function chapterTime(seconds) {
    const milliseconds = Math.round(seconds * 1000);
    const two = (value) => String(Math.floor(value)).padStart(2, '0');
    return `${two(milliseconds / 3_600_000)}:${two(milliseconds / 60_000 % 60)}:` +
        `${two(milliseconds / 1000 % 60)}.${String(milliseconds % 1000).padStart(3, '0')}`;
}

function commentHeader(title, chapters) {
    const comments = [`TITLE=${title}`, ...chapters.flatMap(({ title: name, seconds }, index) => {
        const key = `CHAPTER${String(index + 1).padStart(3, '0')}`;
        return [`${key}=${chapterTime(seconds)}`, `${key}NAME=${[...name].slice(0, MAX_CHAPTER_NAME).join('')}`];
    })].map((comment) => utf8(comment.replace(/\s+/g, ' ')));
    const vendor = utf8('Kokoro TTS Extension');
    return join([utf8('OpusTags'), u32(vendor.length), vendor, u32(comments.length),
        ...comments.flatMap((comment) => [u32(comment.length), comment])]);
}

/**
 * @param {{ packets: Uint8Array[], seconds: number, inputRateHz: number, title: string,
 *     chapters: { title: string, seconds: number }[] }} audio packets of 20 ms each
 * @returns {Uint8Array[]} the parts of the file
 */
export function oggOpusFile({ packets, seconds, inputRateHz, title, chapters }) {
    const ogg = oggWriter();
    ogg.addHeader(join([utf8('OpusHead'), [1, 1, PRE_SKIP & 255, PRE_SKIP >> 8],
        u32(inputRateHz), [0, 0, 0]]));
    ogg.addHeader(commentHeader(title, chapters));
    const samplesInPacket = OPUS_RATE_HZ / 50;
    // The last packet is filled up with silence, which a player leaves out.
    const end = PRE_SKIP + Math.round(seconds * OPUS_RATE_HZ);
    let segments = [];
    let body = [];
    packets.forEach((packet, index) => {
        segments.push(...segmentsOf(packet));
        body.push(packet);
        const isLast = index === packets.length - 1;
        const hasRoom = segments.length + segmentsOf(packets[index + 1] || packet).length <= MAX_SEGMENTS;
        if (!isLast && hasRoom && body.length < PACKETS_PER_PAGE) return;
        ogg.addPage(segments, join(body), {
            granule: isLast ? Math.min(end, packets.length * samplesInPacket) : (index + 1) * samplesInPacket,
            isLast,
        });
        segments = [];
        body = [];
    });
    return ogg.pages;
}

/** Not in Firefox for Android, nor in Firefox's player in a page without HTTPS. */
export function canEncodeOpus() {
    return typeof AudioEncoder === 'function' && typeof AudioData === 'function';
}

/** Encodes sentence after sentence, so that a long text needs little memory. */
export function createOpusFile() {
    const packets = [];
    let encoder = null;
    let failure = null;
    let rate = 0;
    let samples = 0;
    return {
        /** Seconds of audio so far. */
        get seconds() { return rate ? samples / rate : 0; },
        /** @param {Int16Array} pcm mono */
        add(pcm, sampleRateHz) {
            if (failure) throw failure;
            if (!encoder) {
                rate = sampleRateHz;
                encoder = new AudioEncoder({
                    output: (chunk) => {
                        const packet = new Uint8Array(chunk.byteLength);
                        chunk.copyTo(packet);
                        packets.push(packet);
                    },
                    error: (error) => { failure = error; },
                });
                encoder.configure({
                    codec: 'opus', sampleRate: rate, numberOfChannels: 1, bitrate: BITRATE,
                    opus: { frameDuration: 20_000 },
                });
            }
            if (sampleRateHz !== rate) throw new TypeError('The audio changes its sample rate');
            const audio = new AudioData({
                format: 's16', sampleRate: rate, numberOfFrames: pcm.length, numberOfChannels: 1,
                timestamp: Math.round(samples / rate * 1_000_000), data: pcm,
            });
            encoder.encode(audio);
            audio.close();
            samples += pcm.length;
        },
        /** @returns {Promise<Blob>} */
        async finish({ title, chapters }) {
            await encoder.flush();
            if (failure) throw failure;
            return new Blob(oggOpusFile({
                packets, seconds: this.seconds, inputRateHz: rate, title, chapters,
            }), { type: 'audio/ogg' });
        },
        /** Also stops an encoder that is still working. */
        close() {
            if (encoder && encoder.state !== 'closed') encoder.close();
        },
    };
}
