/**
 * Scoped audio export helpers (#197).
 *
 * Pure orchestration: resolve scopes, enforce documented size limits, merge
 * mono PCM WAV in order, and never concatenate compressed MP3 byte streams.
 * Overlay / reader UI wires synthesis + downloads on top of these helpers.
 */

import {
    DOCUMENT_EXPORT_LIMITS,
    assertDocumentCollectionBudget,
    escapePlainTextAsHtml,
    blocksSpeakableCharCount,
} from './document-export-limits.js';
import { createOpusFile } from './ogg-opus.js';

export { assertDocumentCollectionBudget } from './document-export-limits.js';

export const EXPORT_SCOPE = Object.freeze({
    SENTENCE: 'sentence',
    CHAPTER: 'chapter',
    ARTICLE: 'article',
    DOCUMENT: 'document',
});

/** Documented hard caps — refuse rather than freeze the reader or grow without bound. */
export const EXPORT_LIMITS = Object.freeze({
    MAX_SENTENCES: DOCUMENT_EXPORT_LIMITS.MAX_SENTENCES,
    MAX_CHARS: DOCUMENT_EXPORT_LIMITS.MAX_CHARS,
    /** Cap chapters pulled into an Entire-document export. */
    MAX_CHAPTERS: DOCUMENT_EXPORT_LIMITS.MAX_CHAPTERS,
    /** 30 minutes of 24 kHz mono PCM across the whole merged export. */
    MAX_PCM_SAMPLES: 24_000 * 60 * 30,
    /** The same for a small file (#442), which is encoded while the audio is made. */
    MAX_SMALL_FILE_SAMPLES: 24_000 * 60 * 60 * 5,
    MAX_CONCURRENCY: 1,
    /**
     * Cap concurrent export download Blob URLs (independent of exportInFlight).
     * Cancel/restart must not accumulate unbounded Save As leases.
     */
    MAX_OUTSTANDING_DOWNLOADS: 1,
});

const LOCAL_BACKENDS = new Set(['mediapipe', 'onnx']);

function throwAbort() {
    throw new DOMException('Audio export cancelled', 'AbortError');
}

function ensureNotAborted(signal) {
    if (signal?.aborted) throwAbort();
}

/** Settle promptly when `signal` aborts, without cancelling the underlying work. */
function raceAbortable(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) {
        return Promise.reject(
            new DOMException('Audio export cancelled', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            cleanup();
            reject(new DOMException('Audio export cancelled', 'AbortError'));
        };
        const cleanup = () => signal.removeEventListener('abort', onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            (value) => { cleanup(); resolve(value); },
            (error) => { cleanup(); reject(error); },
        );
    });
}

function ensureExportSession(signal, isSessionValid) {
    ensureNotAborted(signal);
    if (typeof isSessionValid === 'function' && isSessionValid() === false) {
        throwAbort();
    }
}

function asUint8(bytes) {
    return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

function arrayBufferView(bytes) {
    const view = asUint8(bytes);
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}

/** MPEG-1 Layer III bitrate table (kbps); index 0 = free, 15 = bad. */
const MPEG1_L3_BITRATE_KBPS = Object.freeze([
    0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
]);
/** MPEG-2 / MPEG-2.5 Layer III bitrate table (kbps). */
const MPEG2_L3_BITRATE_KBPS = Object.freeze([
    0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
]);
/** Sample rates (Hz) by MPEG version; index 3 = reserved. */
const MPEG_SAMPLE_RATE_HZ = Object.freeze({
    // versionBits 3 = MPEG-1
    3: Object.freeze([44100, 48000, 32000]),
    // versionBits 2 = MPEG-2 (includes Kokoro FastAPI 24 kHz)
    2: Object.freeze([22050, 24000, 16000]),
    // versionBits 0 = MPEG-2.5
    0: Object.freeze([11025, 12000, 8000]),
});

/**
 * ID3v2 tag byte length including the 10-byte header (and optional footer).
 * Returns -1 when the header is truncated or synchsafe size is invalid.
 */
function id3v2TagLength(u8) {
    if (u8.length < 10) return -1;
    if (u8[0] !== 0x49 || u8[1] !== 0x44 || u8[2] !== 0x33) return -1;
    // Synchsafe 28-bit size of the tag body (excludes header; may exclude footer).
    for (let i = 6; i <= 9; i++) {
        if (u8[i] & 0x80) return -1;
    }
    const bodySize = (u8[6] << 21) | (u8[7] << 14) | (u8[8] << 7) | u8[9];
    let total = 10 + bodySize;
    // Footer present (v2.4) — another 10 bytes after the body.
    if (u8[5] & 0x10) total += 10;
    if (total < 10 || total > u8.length) return -1;
    return total;
}

/**
 * Byte length of one MPEG Layer III frame starting at `offset`, or -1.
 * Accepts MPEG-1 / MPEG-2 / MPEG-2.5 Layer III with a complete frame payload.
 * Kokoro-FastAPI emits 24 kHz audio as MPEG-2 Layer III.
 */
function mpegLayer3FrameLength(u8, offset) {
    if (offset + 4 > u8.length) return -1;
    if (u8[offset] !== 0xFF || (u8[offset + 1] & 0xE0) !== 0xE0) return -1;
    const b1 = u8[offset + 1];
    const b2 = u8[offset + 2];
    const versionBits = (b1 >> 3) & 0x3;
    const layerBits = (b1 >> 1) & 0x3;
    // Layer III only. versionBits 1 is reserved.
    if (layerBits !== 1 || versionBits === 1) return -1;
    const bitrateIdx = (b2 >> 4) & 0xf;
    const sampleIdx = (b2 >> 2) & 0x3;
    const padding = (b2 >> 1) & 0x1;
    if (bitrateIdx === 0 || bitrateIdx === 15 || sampleIdx === 3) return -1;
    const rates = MPEG_SAMPLE_RATE_HZ[versionBits];
    if (!rates) return -1;
    const bitrateKbps = versionBits === 3
        ? MPEG1_L3_BITRATE_KBPS[bitrateIdx]
        : MPEG2_L3_BITRATE_KBPS[bitrateIdx];
    if (!bitrateKbps) return -1;
    const sampleRate = rates[sampleIdx];
    // MPEG-1 Layer III uses 144; MPEG-2/2.5 Layer III uses 72.
    const coeff = versionBits === 3 ? 144 : 72;
    const frameLen = Math.floor((coeff * bitrateKbps * 1000) / sampleRate) + padding;
    if (frameLen < 4 || offset + frameLen > u8.length) return -1;
    return frameLen;
}

/**
 * True when bytes contain a valid MPEG Layer III audio frame (MPEG-1/2/2.5),
 * optionally preceded by a well-bounded ID3v2 tag. Rejects metadata-only
 * payloads, truncated frames, free/bad bitrate, and non-Layer-III sync words.
 */
export function looksLikeMp3(bytes) {
    const u8 = asUint8(bytes);
    let offset = 0;
    if (u8.length >= 3 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
        const tagLen = id3v2TagLength(u8);
        if (tagLen < 0) return false;
        offset = tagLen;
    }
    return mpegLayer3FrameLength(u8, offset) > 0;
}

/**
 * @param {{
 *   sourceKind: 'article' | 'reader-chapter' | 'selection',
 *   documentExportAvailable?: boolean,
 * }} opts
 * @returns {Array<{ id: string, available: boolean, reason?: string }>}
 */
export function listAvailableScopes({
    sourceKind,
    documentExportAvailable = true,
}) {
    const kind = sourceKind === 'reader-chapter' || sourceKind === 'article' ||
        sourceKind === 'selection'
        ? sourceKind
        : 'selection';

    if (kind === 'reader-chapter') {
        const documentScope = documentExportAvailable === true
            ? { id: EXPORT_SCOPE.DOCUMENT, available: true }
            : {
                id: EXPORT_SCOPE.DOCUMENT,
                available: false,
                reason: 'Entire-document export is not available for this file type yet',
            };
        return [
            { id: EXPORT_SCOPE.SENTENCE, available: true },
            { id: EXPORT_SCOPE.CHAPTER, available: true },
            documentScope,
        ];
    }

    // Webpage article extraction and ordinary selections expose the loaded
    // sentence list as "Full article" (or full selection).
    return [
        { id: EXPORT_SCOPE.SENTENCE, available: true },
        { id: EXPORT_SCOPE.ARTICLE, available: true },
    ];
}

/**
 * Sentence range of the chapter being read. One EPUB file, and so one player
 * document, can hold several chapters.
 * @param {{
 *   sentences: Array<{ blockIndex?: number }>,
 *   currentIndex: number,
 *   chapterStarts: number[],
 * }} opts chapterStarts: ascending block indices, without the first block
 * @returns {{ start: number, end: number }} end is exclusive
 */
export function currentChapterRange({ sentences, currentIndex, chapterStarts }) {
    const currentBlock = sentences[currentIndex]?.blockIndex;
    const firstBlock = chapterStarts.findLast(block => block <= currentBlock);
    const nextBlock = chapterStarts.find(block => block > currentBlock);
    const start = firstBlock === undefined ? 0
        : sentences.findIndex(sentence => sentence.blockIndex >= firstBlock);
    const end = nextBlock === undefined ? -1
        : sentences.findIndex(sentence => sentence.blockIndex >= nextBlock);
    return { start, end: end === -1 ? sentences.length : end };
}

/**
 * @param {{
 *   scope: string, currentIndex: number, sentenceCount: number,
 *   chapterRange?: { start: number, end: number }|null,
 * }} opts
 * @returns {number[]}
 */
export function resolveExportIndices({
    scope, currentIndex, sentenceCount, chapterRange = null,
}) {
    if (!Number.isInteger(sentenceCount) || sentenceCount < 1) {
        throw new RangeError('Export requires at least one sentence');
    }
    if (!Number.isInteger(currentIndex) || currentIndex < 0 ||
        currentIndex >= sentenceCount) {
        throw new RangeError('Invalid current sentence index for export');
    }

    if (scope === EXPORT_SCOPE.SENTENCE) return [currentIndex];
    if (scope === EXPORT_SCOPE.CHAPTER && chapterRange) {
        const { start, end } = chapterRange;
        return Array.from({ length: end - start }, (_, i) => start + i);
    }
    if (scope === EXPORT_SCOPE.CHAPTER || scope === EXPORT_SCOPE.ARTICLE ||
        scope === EXPORT_SCOPE.DOCUMENT) {
        // Document scope uses a pre-flattened multi-chapter sentence list.
        return Array.from({ length: sentenceCount }, (_, i) => i);
    }
    throw new RangeError('Unknown export scope: ' + String(scope));
}

function usableDocumentChapterBlocks(chapter) {
    if (!Array.isArray(chapter?.blocks)) return [];
    return chapter.blocks.filter(block => {
        if (!block || typeof block !== 'object') return false;
        if (typeof block.content === 'string' && block.content.trim()) return true;
        if (typeof block.html === 'string' && block.html.trim()) return true;
        return false;
    });
}

function chapterHasSpeakableContent(chapter) {
    if (usableDocumentChapterBlocks(chapter).length > 0) return true;
    return typeof chapter?.text === 'string' && Boolean(chapter.text.trim());
}

/**
 * Normalize a document-export chapter into processContent blocks.
 * Prefer usable structured blocks; fall back to escaped plain text when the
 * block list is empty or contains only null/blank entries.
 */
export function normalizeDocumentChapterBlocks(chapter) {
    const usable = usableDocumentChapterBlocks(chapter);
    if (usable.length > 0) return usable;
    const plain = typeof chapter?.text === 'string' ? chapter.text.trim() : '';
    if (!plain) return [];
    return [{
        type: 'text',
        content: plain,
        html: escapePlainTextAsHtml(plain),
    }];
}

/**
 * Raw character weight for the representation normalizeDocumentChapterBlocks
 * will actually process (usable blocks, else plain-text fallback).
 */
export function documentChapterRawCharCount(chapter) {
    const usable = usableDocumentChapterBlocks(chapter);
    if (usable.length > 0) return blocksSpeakableCharCount(usable);
    return typeof chapter?.text === 'string' ? chapter.text.length : 0;
}

/**
 * Validate ordered chapter parts before sentence flattening.
 * Accepts structured `blocks` and/or plain `text`.
 * @param {{ chapters: Array<{ href?: string, label?: string, text?: string, blocks?: object[] }> }} opts
 */
export function assertDocumentChapterPlan({ chapters }) {
    if (!Array.isArray(chapters) || chapters.length === 0) {
        throw new RangeError('Document export requires at least one chapter');
    }
    if (chapters.length > EXPORT_LIMITS.MAX_CHAPTERS) {
        throw new RangeError(
            'Export exceeds the ' + EXPORT_LIMITS.MAX_CHAPTERS +
            '-chapter limit; export chapters individually');
    }
    let nonempty = 0;
    let rawChars = 0;
    for (let i = 0; i < chapters.length; i++) {
        const chapter = chapters[i];
        if (!chapter || typeof chapter !== 'object') {
            throw new TypeError('Document chapter missing at index ' + i);
        }
        if (!Array.isArray(chapter.blocks) && typeof chapter.text !== 'string') {
            throw new TypeError(
                'Document chapter needs blocks or text at index ' + i);
        }
        if (chapterHasSpeakableContent(chapter)) nonempty += 1;
        rawChars += documentChapterRawCharCount(chapter);
        if (rawChars > EXPORT_LIMITS.MAX_CHARS) {
            throw new RangeError(
                'Export exceeds the ' + EXPORT_LIMITS.MAX_CHARS +
                '-character length limit; choose a smaller scope');
        }
    }
    if (nonempty === 0) {
        throw new RangeError('Document export found no readable chapter text');
    }
}

/**
 * Flatten ordered chapter blocks into player sentences via processContent.
 * Enforces running sentence/char budgets while flattening (fail early).
 *
 * @param {{
 *   chapters: Array<{ text?: string, label?: string, blocks?: object[] }>,
 *   processContent: Function,
 *   segmenter: { segment: Function },
 *   planChapter?: (blocks: object[]) => object,
 * }} opts planChapter: which blocks of a whole chapter to skip. It is passed on
 *   to processContent, which gets one block at a time.
 * @returns {Array<{ text: string, blockIndex: number, isHeading?: boolean }>}
 */
export function flattenDocumentExportSentences({
    chapters,
    processContent,
    segmenter,
    planChapter = () => null,
}) {
    assertDocumentChapterPlan({ chapters });
    if (typeof processContent !== 'function') {
        throw new TypeError('Document export requires processContent');
    }
    if (!segmenter || typeof segmenter.segment !== 'function') {
        throw new TypeError('Document export requires an Intl sentence segmenter');
    }
    const sentences = [];
    let chars = 0;
    let blockIndex = 0;
    for (const chapter of chapters) {
        const blocks = normalizeDocumentChapterBlocks(chapter);
        if (blocks.length === 0) continue;
        const skipPlan = planChapter(blocks);
        let chapterTitle = chapter.label;
        for (const [skipOffset, block] of blocks.entries()) {
            const remainingSentenceBudget =
                EXPORT_LIMITS.MAX_SENTENCES - sentences.length;
            const result = processContent([block], segmenter, { skipPlan, skipOffset });
            const parts = Array.isArray(result?.sentences) ? result.sentences : [];
            blockIndex++;
            let emitted = 0;
            for (const part of parts) {
                if (typeof part?.text !== 'string' || !part.text.trim()) continue;
                emitted += 1;
                if (emitted > remainingSentenceBudget) {
                    throw new RangeError(
                        'Export exceeds the ' + EXPORT_LIMITS.MAX_SENTENCES +
                        '-sentence limit; split the document or export a smaller scope');
                }
                chars += part.text.length;
                if (chars > EXPORT_LIMITS.MAX_CHARS) {
                    throw new RangeError(
                        'Export exceeds the ' + EXPORT_LIMITS.MAX_CHARS +
                        '-character length limit; choose a smaller scope');
                }
                // Each block is processed alone, so its index in the text is the count here.
                sentences.push({
                    text: part.text, blockIndex,
                    ...(part.isHeading ? { isHeading: true, sourceText: part.sourceText } : {}),
                    ...(chapterTitle ? { chapterTitle } : {}),
                });
                chapterTitle = ''; // only at the first sentence
            }
        }
    }
    if (sentences.length === 0) {
        throw new RangeError('Document export produced no speakable sentences');
    }
    return sentences;
}

/**
 * @param {{ indices: number[], sentences: Array<{ text?: string }> }} opts
 */
export function assertExportBounds({ indices, sentences }) {
    if (!Array.isArray(indices) || indices.length === 0) {
        throw new RangeError('Export requires a nonempty sentence range');
    }
    if (indices.length > EXPORT_LIMITS.MAX_SENTENCES) {
        throw new RangeError(
            'Export exceeds the ' + EXPORT_LIMITS.MAX_SENTENCES +
            '-sentence limit; split the document or export a smaller scope');
    }
    let chars = 0;
    for (const index of indices) {
        const text = sentences?.[index]?.text;
        if (typeof text !== 'string') {
            throw new TypeError('Export sentence text missing at index ' + index);
        }
        chars += text.length;
        if (chars > EXPORT_LIMITS.MAX_CHARS) {
            throw new RangeError(
                'Export exceeds the ' + EXPORT_LIMITS.MAX_CHARS +
                '-character length limit; choose a smaller scope');
        }
    }
}

/** Linux allows 255 bytes for a name; the rest is for the scope and the part numbers. */
const MAX_BASENAME_BYTES = 200;

/** Cuts between whole characters, so that no surrogate pair is cut in half. */
function shortName(name, maxCharacters) {
    const characters = Array.from(name).slice(0, maxCharacters);
    while (new Blob(characters).size > MAX_BASENAME_BYTES) characters.pop();
    return characters.join('').trim();
}

/** Keeps letters and digits of any script; other characters become "_". */
export function safeExportBasename(title) {
    const raw = typeof title === 'string' ? title.normalize('NFC') : '';
    return shortName(raw.replace(/[^\p{L}\p{M}\p{N} _-]/gu, '_').trim(), 90) || 'kokoro';
}

/**
 * @param {{
 *   title: string,
 *   scope: string,
 *   extension: string,
 *   sentenceNumber?: number,
 *   partIndex?: number,
 *   partCount?: number,
 * }} opts
 */
export function buildExportFilename({
    title,
    scope,
    extension,
    sentenceNumber,
    partIndex,
    partCount,
}) {
    const base = safeExportBasename(title);
    const ext = String(extension || '').replace(/^\./, '') || 'bin';
    if (scope === EXPORT_SCOPE.SENTENCE) {
        const n = Number.isInteger(sentenceNumber) && sentenceNumber > 0
            ? sentenceNumber
            : 1;
        return base + '-sentence-' + n + '.' + ext;
    }
    let name = base + '-' + scope;
    if (Number.isInteger(partIndex) && Number.isInteger(partCount) &&
        partCount > 1 && partIndex >= 1) {
        const width = String(partCount).length;
        const part = String(partIndex).padStart(Math.max(2, width), '0');
        const total = String(partCount).padStart(Math.max(2, width), '0');
        name += '-part-' + part + '-of-' + total;
    }
    return name + '.' + ext;
}

/**
 * Folder (inside the browser's download folder) for an export of many files.
 * The time keeps the files of two exports of the same text apart.
 */
export function buildExportFolderName({ title, scope, now = new Date() }) {
    const two = value => String(value).padStart(2, '0');
    const date = [now.getFullYear(), two(now.getMonth() + 1), two(now.getDate())];
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(two);
    // The files repeat the title: a long one twice is too long a path on Windows.
    const base = shortName(safeExportBasename(title), 40);
    return `${base}-${scope}-${date.join('-')}-${time.join('')}`;
}

/** @param {boolean} [isOneFile] The server gives PCM, which can be merged like the local audio (#412). */
export function exportAudioFormat(backend, isOneFile = false) {
    if (LOCAL_BACKENDS.has(backend) || (backend === 'fastapi' && isOneFile)) return 'wav';
    if (backend === 'fastapi') return 'mp3';
    throw new RangeError('Unknown TTS backend for export: ' + String(backend));
}

/**
 * Local multi-sentence exports merge PCM into one WAV.
 * FastAPI multi-sentence exports download separate MP3 files — never concat bytes —
 * or with `isOneFile` one WAV of PCM parts.
 */
export function exportPackaging(backend, scope, isOneFile = false) {
    const format = exportAudioFormat(backend, isOneFile);
    if (scope === EXPORT_SCOPE.SENTENCE) return 'single';
    if (format === 'wav') return 'merged-wav';
    if (format === 'mp3') return 'separate-files';
    throw new RangeError('Unsupported export packaging');
}

function readFourCC(view, offset) {
    return String.fromCharCode(
        view.getUint8(offset),
        view.getUint8(offset + 1),
        view.getUint8(offset + 2),
        view.getUint8(offset + 3),
    );
}

function parseFmtChunk(view, dataStart) {
    const audioFormat = view.getUint16(dataStart, true);
    if (audioFormat !== 1) {
        throw new TypeError('Expected PCM WAV (format 1)');
    }
    return {
        channels: view.getUint16(dataStart + 2, true),
        sampleRateHz: view.getUint32(dataStart + 4, true),
        bitsPerSample: view.getUint16(dataStart + 14, true),
    };
}

function parseDataChunk(arrayBuffer, dataStart, size) {
    if (size % 2 !== 0) {
        throw new TypeError('WAV data chunk must be 16-bit aligned');
    }
    return new Int16Array(arrayBuffer, dataStart, size / 2);
}

function assertMonoPcm16({ sampleRateHz, channels, bitsPerSample, pcmInt16 }) {
    if (!Number.isInteger(sampleRateHz) || sampleRateHz < 8000 ||
        sampleRateHz > 192000) {
        throw new TypeError('WAV missing a valid sample rate');
    }
    if (channels !== 1) {
        throw new TypeError('Expected mono WAV for export merge');
    }
    if (bitsPerSample !== 16) {
        throw new TypeError('Expected 16-bit PCM WAV for export merge');
    }
    if (!pcmInt16 || pcmInt16.length === 0) {
        throw new TypeError('WAV missing PCM data');
    }
}

/**
 * Parse a PCM WAV buffer into mono int16 samples. Rejects non-PCM / non-mono.
 * @param {ArrayBuffer} arrayBuffer
 * @returns {{ sampleRateHz: number, channels: number, bitsPerSample: number, pcmInt16: Int16Array }}
 */
export function readWavPcm16Mono(arrayBuffer) {
    if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 44) {
        throw new TypeError('Expected a RIFF/WAVE ArrayBuffer');
    }
    const view = new DataView(arrayBuffer);
    if (readFourCC(view, 0) !== 'RIFF' || readFourCC(view, 8) !== 'WAVE') {
        throw new TypeError('Expected RIFF/WAVE audio');
    }

    let offset = 12;
    let sampleRateHz = null;
    let channels = null;
    let bitsPerSample = null;
    let pcmInt16 = null;

    while (offset + 8 <= view.byteLength) {
        const id = readFourCC(view, offset);
        const size = view.getUint32(offset + 4, true);
        const dataStart = offset + 8;
        if (dataStart + size > view.byteLength) {
            throw new TypeError('Truncated WAV chunk');
        }
        if (id === 'fmt ') {
            ({ channels, sampleRateHz, bitsPerSample } =
                parseFmtChunk(view, dataStart));
        } else if (id === 'data') {
            pcmInt16 = parseDataChunk(arrayBuffer, dataStart, size);
        }
        offset = dataStart + size + (size % 2); // word-align
    }

    const parsed = { sampleRateHz, channels, bitsPerSample, pcmInt16 };
    assertMonoPcm16(parsed);
    return parsed;
}

/** The PCM of Kokoro-FastAPI has no header: 16-bit mono at this rate. */
const SERVER_PCM_RATE_HZ = 24_000;
/** RIFF/WAVE, Ogg, FLAC and ID3 (MP3): the beginning of a file in another format. */
const AUDIO_FILE_SIGNATURE = /^(?:RIFF|OggS|fLaC|ID3)/;

/**
 * The raw samples of a server as a WAV file (#412). Anything else, such as an error
 * text or MP3 data, would be saved as noise, so it is refused.
 * @param {{ bytes: ArrayBuffer|Uint8Array, contentType: string }} answer
 * @returns {Uint8Array}
 */
export function wavFromServerPcm({ bytes, contentType }) {
    if (!/^audio\/(?:x-)?pcm\b/i.test(contentType || '')) {
        throw new TypeError(
            'The server sent no PCM audio (got ' + String(contentType || 'no Content-Type') + ')');
    }
    const samples = asUint8(bytes);
    if (samples.length === 0) throw new TypeError('The server sent no audio');
    if (samples.length % 2 !== 0) {
        throw new TypeError('The PCM audio of the server is incomplete (odd number of bytes)');
    }
    if (AUDIO_FILE_SIGNATURE.test(String.fromCharCode(...samples.subarray(0, 4)))) {
        throw new TypeError('The server sent another audio format in place of PCM');
    }
    return encodePcm16WavFromInt16(new Int16Array(arrayBufferView(samples)), SERVER_PCM_RATE_HZ);
}

function encodePcm16WavFromInt16(pcmInt16, sampleRateHz) {
    const bytes = new ArrayBuffer(44 + pcmInt16.length * 2);
    const view = new DataView(bytes);
    const text = (offset, value) => {
        for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
    };
    text(0, 'RIFF');
    view.setUint32(4, 36 + pcmInt16.length * 2, true);
    text(8, 'WAVE');
    text(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRateHz, true);
    view.setUint32(28, sampleRateHz * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    text(36, 'data');
    view.setUint32(40, pcmInt16.length * 2, true);
    new Int16Array(bytes, 44).set(pcmInt16);
    return new Uint8Array(bytes);
}

/**
 * Merge same-format mono PCM WAV buffers into one valid WAV.
 * @param {ArrayBuffer[]} wavBuffers
 * @param {{ maxPcmSamples?: number }} [opts]
 * @returns {Uint8Array}
 */
export function mergeMonoPcm16Wavs(wavBuffers, opts = {}) {
    if (!Array.isArray(wavBuffers) || wavBuffers.length === 0) {
        throw new RangeError('Expected at least one WAV buffer to merge');
    }
    const maxPcmSamples = Number.isInteger(opts.maxPcmSamples) && opts.maxPcmSamples > 0
        ? opts.maxPcmSamples
        : EXPORT_LIMITS.MAX_PCM_SAMPLES;

    const parts = wavBuffers.map(buf => readWavPcm16Mono(buf));
    const sampleRateHz = parts[0].sampleRateHz;
    let total = 0;
    for (const part of parts) {
        if (part.sampleRateHz !== sampleRateHz) {
            throw new TypeError('WAV sample rates must match to merge');
        }
        total += part.pcmInt16.length;
        if (total > maxPcmSamples) {
            throw new RangeError(
                'Merged export exceeds the ' + maxPcmSamples +
                '-sample PCM limit (too long)');
        }
    }

    const merged = new Int16Array(total);
    let offset = 0;
    for (const part of parts) {
        merged.set(part.pcmInt16, offset);
        offset += part.pcmInt16.length;
    }
    return encodePcm16WavFromInt16(merged, sampleRateHz);
}

function releaseAll(releases) {
    for (const release of releases) {
        try {
            release?.();
        } catch {
            // Best-effort reclaim; export failure path must still surface.
        }
    }
    releases.length = 0;
}

function partProgressMessage(verb, index, total) {
    if (total === 1) {
        return verb === 'Generating' ? 'Generating audio' :
            verb === 'Downloading' ? 'Downloading export' :
                'Download started';
    }
    const ordinal = index + 1;
    if (verb === 'Downloaded') {
        return 'Downloaded part ' + ordinal + '/' + total;
    }
    return verb + ' part ' + ordinal + '/' + total;
}

function assertVerifiedMp3(format, contentType, bytes) {
    if (format !== 'mp3') return;
    if (!contentType || !/mpeg|mp3|audio\/mpeg/i.test(contentType)) {
        throw new TypeError(
            'Refusing to label non-MP3 Content-Type as MP3 (got ' +
            String(contentType || 'missing') + ')');
    }
    if (!looksLikeMp3(bytes)) {
        throw new TypeError(
            'Refusing to save non-MP3 bytes as .mp3 (invalid MPEG Layer III frame)');
    }
}

async function downloadCompressedParts({
    indices,
    scope,
    title,
    format,
    signal,
    isSessionValid,
    fetchAudioBytes,
    downloadFile,
    onProgress,
    releases,
}) {
    const total = indices.length;
    // One Save As window for each sentence would make a long export unusable,
    // so many files go into one new folder without asking.
    const folder = total > 1 ? buildExportFolderName({ title, scope }) : '';
    for (let i = 0; i < total; i++) {
        ensureExportSession(signal, isSessionValid);
        const index = indices[i];
        onProgress({
            phase: 'synthesize',
            completed: i,
            total,
            message: partProgressMessage('Generating', i, total),
        });
        const chunk = await fetchAudioBytes(index);
        const release = chunk.release || (() => {});
        releases.push(release);
        try {
            ensureExportSession(signal, isSessionValid);
            const bytes = asUint8(chunk.bytes);
            assertVerifiedMp3(format, chunk.contentType, bytes);
            const filename = buildExportFilename({
                title,
                scope,
                extension: format,
                partIndex: total > 1 ? i + 1 : undefined,
                partCount: total > 1 ? total : undefined,
                sentenceNumber: index + 1,
            });
            onProgress({
                phase: 'download',
                completed: i,
                total,
                message: partProgressMessage('Downloading', i, total),
            });
            const blob = new Blob([bytes], {
                type: chunk.contentType || 'audio/mpeg',
            });
            // Hand lease to downloadFile before await so abort/catch cannot
            // double-release while the browser still needs the Blob URL.
            const at = releases.indexOf(release);
            if (at >= 0) releases.splice(at, 1);
            // Race abort so Cancel unblocks even if Save As is still open;
            // downloadFile retains the lease until browser terminal state.
            await raceAbortable(
                downloadFile({ blob, bytes, filename, folder, release }),
                signal,
            );
            ensureExportSession(signal, isSessionValid);
            onProgress({
                phase: 'download',
                completed: i + 1,
                total,
                message: partProgressMessage('Downloaded', i, total),
            });
        } catch (error) {
            if (releases.includes(release)) {
                release();
                const idx = releases.indexOf(release);
                if (idx >= 0) releases.splice(idx, 1);
            }
            throw error;
        }
    }
    return total;
}

/**
 * Where chapters begin (#442): those of the document, or the headings of a text without any.
 * @param {{ sentences: Array<object>, indices: number[] }} opts
 * @returns {Array<{ index: number, title: string }>} index: the first sentence
 */
export function findChapterMarks({ sentences, indices }) {
    const chapters = indices.filter(index => sentences[index].chapterTitle)
        .map(index => ({ index, title: sentences[index].chapterTitle }));
    if (chapters.length > 1) return chapters;
    const headings = [];
    let headingBlock = null;
    for (const index of indices) {
        const { isHeading, blockIndex, sourceText, text } = sentences[index];
        if (!isHeading) continue;
        const title = sourceText || text;
        if (headings.length && blockIndex === headingBlock) headings.at(-1).title += ' ' + title;
        else headings.push({ index, title });
        headingBlock = blockIndex;
    }
    return headings;
}

/** Keeps the WAV parts and joins them at the end. */
function wavTarget(packaging) {
    const parts = [];
    return {
        extension: 'wav',
        add: ({ pcmInt16, sampleRateHz }, wav) => {
            parts.push(wav || encodePcm16WavFromInt16(pcmInt16, sampleRateHz).buffer);
        },
        finish: () => {
            const bytes = buildMergedWavBytes(parts, packaging);
            return { bytes, blob: new Blob([bytes], { type: 'audio/wav' }) };
        },
        close: () => {},
    };
}

/** One small file with chapter marks, encoded while the audio is made (#442). */
function opusTarget({ title, sentences, indices }) {
    const file = createOpusFile();
    const marks = findChapterMarks({ sentences, indices });
    const chapters = [];
    // A sentence that the voice cannot read may be the first one of a chapter.
    const startChapters = (index) => {
        while (marks.length && marks[0].index <= index) {
            const { title: name } = marks.shift();
            if (chapters.at(-1)?.seconds === file.seconds) chapters.pop();
            chapters.push({ title: name, seconds: file.seconds });
        }
    };
    return {
        extension: 'opus',
        add: ({ pcmInt16, sampleRateHz }, wav, index) => {
            if (wav) startChapters(index);
            file.add(pcmInt16, sampleRateHz);
        },
        finish: async () => ({ blob: await file.finish({ title, chapters }) }),
        close: () => file.close(),
    };
}

async function collectPcmParts(target, {
    indices,
    format,
    signal,
    isSessionValid,
    fetchAudioBytes,
    onProgress,
    maxPcmSamples = EXPORT_LIMITS.MAX_PCM_SAMPLES,
    pauseAfterMs = () => 0,
}) {
    if (format !== 'wav') {
        throw new TypeError('Merged export requires WAV');
    }
    const sampleCap = Number.isInteger(maxPcmSamples) && maxPcmSamples > 0
        ? maxPcmSamples
        : EXPORT_LIMITS.MAX_PCM_SAMPLES;
    const total = indices.length;
    let hasAudio = false;
    let runningSamples = 0;
    let pauseMs = 0; // before the next sentence that can be read
    for (let i = 0; i < total; i++) {
        ensureExportSession(signal, isSessionValid);
        onProgress({
            phase: 'synthesize',
            completed: i,
            total,
            message: 'Generating ' + (i + 1) + '/' + total,
        });
        const chunk = await fetchAudioBytes(indices[i]);
        const pauseBeforeMs = hasAudio ? pauseMs : 0;
        pauseMs = Math.max(chunk ? 0 : pauseMs, pauseAfterMs(indices[i]));
        if (!chunk) continue; // the voice cannot read this sentence
        const release = chunk.release || (() => {});
        try {
            ensureExportSession(signal, isSessionValid);
            // Own a copy immediately, then drop the synthesis lease so memory
            // stays bounded to export buffers rather than live blob URLs.
            const owned = arrayBufferView(chunk.bytes);
            release();
            const parsed = readWavPcm16Mono(owned);
            const pause = new Int16Array(Math.round(pauseBeforeMs * parsed.sampleRateHz / 1000));
            runningSamples += parsed.pcmInt16.length + pause.length;
            if (runningSamples > sampleCap) {
                throw new RangeError(
                    'Export exceeds the ' + sampleCap +
                    '-sample PCM limit (too long)');
            }
            if (pause.length) {
                target.add({ pcmInt16: pause, sampleRateHz: parsed.sampleRateHz }, null, indices[i]);
            }
            target.add(parsed, owned, indices[i]);
            hasAudio = true;
            onProgress({
                phase: 'synthesize',
                completed: i + 1,
                total,
                message: 'Generated ' + (i + 1) + '/' + total,
            });
        } catch (error) {
            release();
            throw error;
        }
    }
    if (!hasAudio) throw new Error("The chosen voice can't read this text");
}

function buildMergedWavBytes(wavParts, packaging) {
    if (packaging === 'single' || wavParts.length === 1) {
        const outBytes = asUint8(wavParts[0]);
        readWavPcm16Mono(arrayBufferView(outBytes));
        return outBytes;
    }
    return mergeMonoPcm16Wavs(wavParts);
}

async function downloadMergedExport({
    indices,
    scope,
    title,
    format,
    packaging,
    signal,
    isSessionValid,
    fetchAudioBytes,
    downloadFile,
    onProgress,
    maxPcmSamples,
    pauseAfterMs,
    sentences,
    isSmallFile,
}) {
    const target = isSmallFile
        ? opusTarget({ title, sentences, indices }) : wavTarget(packaging);
    let file;
    try {
        await collectPcmParts(target, {
            indices,
            format,
            signal,
            isSessionValid,
            fetchAudioBytes,
            onProgress,
            maxPcmSamples,
            pauseAfterMs,
        });
        ensureExportSession(signal, isSessionValid);
        file = await raceAbortable(Promise.resolve(target.finish()), signal);
    } finally {
        target.close();
    }
    ensureExportSession(signal, isSessionValid);
    const filename = buildExportFilename({
        title,
        scope,
        extension: target.extension,
        sentenceNumber: indices[0] + 1,
    });
    onProgress({
        phase: 'download',
        completed: indices.length,
        total: indices.length,
        message: 'Downloading export',
    });
    // Source leases were released as each chunk was copied; no-op release.
    await raceAbortable(downloadFile({
        ...file,
        filename,
        release: () => {},
    }), signal);
    // Cancel during Save As must not return success after the download settles.
    ensureExportSession(signal, isSessionValid);
    return 1;
}

/**
 * Orchestrate a scoped export. Callers supply synthesis + download hooks so
 * Jest can mock backends; production wires AudioManager + downloads API.
 *
 * @param {object} options
 */
export async function runScopedAudioExport({
    scope,
    currentIndex,
    chapterRange = null,
    sentences,
    backend,
    title,
    signal = null,
    isSessionValid = () => true,
    isSmallFile = false,
    maxPcmSamples = isSmallFile
        ? EXPORT_LIMITS.MAX_SMALL_FILE_SAMPLES : EXPORT_LIMITS.MAX_PCM_SAMPLES,
    fetchAudioBytes,
    downloadFile,
    onProgress = () => {},
    isOneFile = isSmallFile,
    pauseAfterMs = () => 0,
}) {
    if (typeof fetchAudioBytes !== 'function' || typeof downloadFile !== 'function') {
        throw new TypeError('Export requires fetchAudioBytes and downloadFile');
    }

    const indices = resolveExportIndices({
        scope,
        currentIndex,
        chapterRange,
        sentenceCount: sentences.length,
    });
    assertExportBounds({ indices, sentences });

    const format = exportAudioFormat(backend, isOneFile);
    const packaging = exportPackaging(backend, scope, isOneFile);
    const releases = [];
    const useCompressedParts = packaging === 'separate-files' ||
        (packaging === 'single' && format === 'mp3');

    try {
        ensureExportSession(signal, isSessionValid);
        if (useCompressedParts) {
            // FastAPI (or any compressed stream): one verified file per chunk.
            // Never concatenate MP3 byte streams into a fake single file.
            const files = await downloadCompressedParts({
                indices,
                scope,
                title,
                format,
                signal,
                isSessionValid,
                fetchAudioBytes,
                downloadFile,
                onProgress,
                releases,
            });
            return { packaging, format, files };
        }

        const files = await downloadMergedExport({
            indices,
            scope,
            title,
            format,
            packaging,
            signal,
            isSessionValid,
            fetchAudioBytes,
            downloadFile,
            onProgress,
            maxPcmSamples,
            pauseAfterMs,
            sentences,
            isSmallFile,
        });
        return { packaging, format, files };
    } catch (error) {
        releaseAll(releases);
        if (signal?.aborted || error?.name === 'AbortError') throwAbort();
        throw error;
    }
}
