/**
 * #197 — scoped audio export (sentence / chapter / article).
 * First slice: pure helpers + orchestrator; no MP3 byte concatenation.
 */
const {
    EXPORT_SCOPE,
    EXPORT_LIMITS,
    listAvailableScopes,
    currentChapterRange,
    resolveExportIndices,
    assertDocumentChapterPlan,
    flattenDocumentExportSentences,
    assertDocumentCollectionBudget,
    normalizeDocumentChapterBlocks,
    assertExportBounds,
    safeExportBasename,
    buildExportFilename,
    buildExportFolderName,
    exportAudioFormat,
    exportPackaging,
    readWavPcm16Mono,
    mergeMonoPcm16Wavs,
    looksLikeMp3,
    runScopedAudioExport,
    wavFromServerPcm,
} = require('../audio-export.js');
const { pauseAfterSentence } = require('../sentence-pauses.js');

function pcmTone(samples, amplitude = 0.25) {
    const out = new Float32Array(samples);
    for (let i = 0; i < samples; i++) out[i] = Math.sin(i / 10) * amplitude;
    return out;
}

function encodeTinyWav(sampleCount, sampleRateHz = 24000) {
    const { encodePcm16Wav } = require('../pcm-wav.js');
    return encodePcm16Wav(pcmTone(sampleCount), sampleRateHz).buffer;
}

/**
 * One MPEG-1 Layer III frame (128 kbps, 44.1 kHz, no CRC).
 * Frame length = floor(144 * bitrate / sampleRate) = 417 bytes.
 */
function encodeValidMp3Frame(fill = 0x00) {
    const frameLen = 417;
    const frame = new Uint8Array(frameLen);
    frame[0] = 0xFF;
    frame[1] = 0xFB; // MPEG1 Layer III, no CRC
    frame[2] = 0x90; // 128 kbps, 44.1 kHz, no padding
    frame[3] = 0x00; // stereo / defaults
    frame.fill(fill, 4);
    return frame;
}

/**
 * MPEG-2 Layer III frame at 24 kHz / 64 kbps (Kokoro-FastAPI sample rate).
 * Header `ff f3 84 c0`; length = floor(72 * 64000 / 24000) = 192.
 */
function encodeValidMpeg2Mp3Frame24k(fill = 0x00) {
    const frameLen = 192;
    const frame = new Uint8Array(frameLen);
    frame[0] = 0xFF;
    frame[1] = 0xF3; // MPEG-2 Layer III, no CRC
    frame[2] = 0x84; // 64 kbps, 24 kHz, no padding
    frame[3] = 0xC0; // mono
    frame.fill(fill, 4);
    return frame;
}

/** ID3v2 header (empty tag body) followed by one valid MPEG frame. */
function encodeValidMp3WithId3() {
    const frame = encodeValidMp3Frame(0x11);
    const out = new Uint8Array(10 + frame.length);
    out.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 0);
    out.set(frame, 10);
    return out.buffer;
}

/** ID3-only / truncated junk that must NOT pass validation. */
function encodeFakeMp3(label) {
    const body = Buffer.from(String(label), 'utf8');
    return Uint8Array.from([
        0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        ...body,
    ]).buffer;
}

function expectSentenceBudgetOverflow({ chapters, processContent, segmenter, expectedCalls }) {
    expect(() => flattenDocumentExportSentences({
        chapters,
        processContent,
        segmenter,
    })).toThrow(/sentence limit/i);
    expect(processContent.mock.calls.map(([blocks]) =>
        blocks.map((block) => block.content))).toEqual(expectedCalls);
}

function installRealTextProcessorGlobals() {
    window.DOMPurify = { sanitize: (html) => html };
    window.nlp = (text) => ({
        contractions: () => ({ expand: () => {} }),
        text: () => text,
        topics: () => ({ out: () => [] }),
    });
    window.transliterate = (text) => text;
}

function overflowText(count = EXPORT_LIMITS.MAX_SENTENCES + 1) {
    return Array.from(
        { length: count },
        (_, index) => 'Sentence ' + index + '.',
    ).join(' ');
}
const singleSentenceSegmenter = {
    segment: (text) => [{ segment: text, index: 0, input: text }],
};

function textBlock(content) {
    return { type: 'text', content, html: content };
}

function withRealProcessContent(chapters) {
    installRealTextProcessorGlobals();
    const { processContent } = require('../text-processor.js');
    const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
    return flattenDocumentExportSentences({
        chapters,
        processContent,
        segmenter,
    });
}

function sentenceBudgetCase({
    name, processContent, chapters, expectedCalls, segmenter = singleSentenceSegmenter,
}) {
    return { name, processContent, chapters, expectedCalls, segmenter };
}

describe('audio-export scopes and bounds (#197)', () => {
    test('lists sentence + article for webpage article sources', () => {
        const scopes = listAvailableScopes({ sourceKind: 'article' });
        expect(scopes.map(s => s.id)).toEqual([
            EXPORT_SCOPE.SENTENCE,
            EXPORT_SCOPE.ARTICLE,
        ]);
        expect(scopes.every(s => s.available)).toBe(true);
    });

    test('lists sentence + chapter + document for reader chapter', () => {
        const scopes = listAvailableScopes({ sourceKind: 'reader-chapter' });
        expect(scopes.map(s => s.id)).toEqual([
            EXPORT_SCOPE.SENTENCE,
            EXPORT_SCOPE.CHAPTER,
            EXPORT_SCOPE.DOCUMENT,
        ]);
        expect(scopes.every(s => s.available)).toBe(true);
    });

    test('disables document scope when reader marks PDF unsupported', () => {
        const scopes = listAvailableScopes({
            sourceKind: 'reader-chapter',
            documentExportAvailable: false,
        });
        const document = scopes.find(s => s.id === EXPORT_SCOPE.DOCUMENT);
        expect(document.available).toBe(false);
        expect(document.reason).toMatch(/not available/i);
        expect(scopes.filter(s => s.available).map(s => s.id)).toEqual([
            EXPORT_SCOPE.SENTENCE,
            EXPORT_SCOPE.CHAPTER,
        ]);
    });

    test('resolveExportIndices covers sentence, chapter, article, and document', () => {
        expect(resolveExportIndices({
            scope: EXPORT_SCOPE.SENTENCE, currentIndex: 2, sentenceCount: 5,
        })).toEqual([2]);
        expect(resolveExportIndices({
            scope: EXPORT_SCOPE.CHAPTER, currentIndex: 0, sentenceCount: 3,
        })).toEqual([0, 1, 2]);
        expect(resolveExportIndices({
            scope: EXPORT_SCOPE.ARTICLE, currentIndex: 1, sentenceCount: 4,
        })).toEqual([0, 1, 2, 3]);
        expect(resolveExportIndices({
            scope: EXPORT_SCOPE.DOCUMENT, currentIndex: 0, sentenceCount: 2,
        })).toEqual([0, 1]);
    });

    test('chapter export covers only the chapter being read (#267)', () => {
        const sentences = [0, 0, 1, 2, 2, 3, 5].map(blockIndex => ({ blockIndex }));
        const chapterStarts = [2, 4];
        const indices = currentIndex => resolveExportIndices({
            scope: EXPORT_SCOPE.CHAPTER, currentIndex, sentenceCount: sentences.length,
            chapterRange: currentChapterRange({ sentences, currentIndex, chapterStarts }),
        });
        expect(indices(1)).toEqual([0, 1, 2]);
        expect(indices(4)).toEqual([3, 4, 5]);
        expect(indices(6)).toEqual([6]);
        expect(currentChapterRange({ sentences, currentIndex: 3, chapterStarts: [] }))
            .toEqual({ start: 0, end: 7 });
    });

    test('assertDocumentChapterPlan enforces chapter caps and nonempty text', () => {
        expect(() => assertDocumentChapterPlan({ chapters: [] }))
            .toThrow(/at least one chapter/i);
        expect(() => assertDocumentChapterPlan({
            chapters: [{ text: '   ' }, { text: '\n' }],
        })).toThrow(/no readable chapter text/i);
        expect(() => assertDocumentChapterPlan({
            chapters: Array.from(
                { length: EXPORT_LIMITS.MAX_CHAPTERS + 1 },
                () => ({ text: 'Hi.' }),
            ),
        })).toThrow(/chapter limit/i);
        expect(() => assertDocumentChapterPlan({
            chapters: [{ text: 'One.' }, { text: 'Two.' }],
        })).not.toThrow();
        expect(() => assertDocumentChapterPlan({
            chapters: [{
                blocks: [{ type: 'text', content: 'x'.repeat(EXPORT_LIMITS.MAX_CHARS + 1) }],
            }],
        })).toThrow(/character length limit/i);
        // Plain-text fallback must count toward the raw character budget.
        expect(() => assertDocumentChapterPlan({
            chapters: [{
                blocks: [],
                text: 'y'.repeat(EXPORT_LIMITS.MAX_CHARS + 1),
            }],
        })).toThrow(/character length limit/i);
    });

    test('normalizeDocumentChapterBlocks falls back to text when blocks are unusable', () => {
        const { documentChapterRawCharCount } = require('../audio-export.js');
        expect(normalizeDocumentChapterBlocks({
            blocks: [null],
            text: 'Read this chapter.',
        })).toEqual([expect.objectContaining({
            content: 'Read this chapter.',
            html: 'Read this chapter.',
        })]);
        expect(documentChapterRawCharCount({
            blocks: [],
            text: 'abc',
        })).toBe(3);
        expect(documentChapterRawCharCount({
            blocks: [{
                type: 'text',
                content: 'Hi',
                html: 'H'.repeat(10_000),
            }],
        })).toBe(2);
    });

    test('assertDocumentCollectionBudget fails before later chapters load', () => {
        const used = assertDocumentCollectionBudget(0, 10);
        expect(used).toBe(10);
        expect(() => assertDocumentCollectionBudget(
            EXPORT_LIMITS.MAX_CHARS - 5, 10,
        )).toThrow(/character length limit/i);
    });

    test('flattenDocumentExportSentences uses real processContent contract', () => {
        const sentences = withRealProcessContent([
            { label: 'A', text: 'Hello world.' },
            { label: 'B', text: '  ' },
            { label: 'C', blocks: [textBlock('Next chapter.')] },
        ]);
        expect(sentences.map(s => s.text).join(' ')).toMatch(/Hello world/);
        expect(sentences.map(s => s.text).join(' ')).toMatch(/Next chapter/);
        expect(normalizeDocumentChapterBlocks({ text: 'Plain <tag>.' })[0].html)
            .toContain('&lt;tag&gt;');
    });

    test.each([
        sentenceBudgetCase({
            name: 'stops when the first chapter alone would exceed the sentence budget',
            processContent: jest.fn((blocks) => {
                if (blocks[0]?.content === 'first') {
                    return {
                        sentences: Array.from(
                            { length: EXPORT_LIMITS.MAX_SENTENCES + 1 },
                            (_, i) => ({ text: 'Sentence ' + i + '.' }),
                        ),
                    };
                }
                return { sentences: [{ text: 'Should not flatten.' }] };
            }),
            chapters: [
                { text: 'first' },
                { text: 'overflow' },
            ],
            expectedCalls: [['first']],
        }),
        sentenceBudgetCase({
            name: 'checks the next block once the remaining budget is exhausted and rejects only when it emits a sentence',
            processContent: jest.fn((blocks) => {
                const text = blocks.map((block) => block.content).join(' ');
                if (text === 'A.') {
                    return {
                        sentences: Array.from(
                            { length: EXPORT_LIMITS.MAX_SENTENCES },
                            () => ({ text: 'A.' }),
                        ),
                    };
                }
                return { sentences: [{ text }] };
            }),
            chapters: [{
                blocks: [
                    textBlock('A.'),
                    textBlock('B.'),
                ],
            }],
            expectedCalls: [['A.'], ['B.']],
        }),
        sentenceBudgetCase({
            name: 'rejects a single block that would exceed the remaining sentence budget',
            segmenter: new Intl.Segmenter('en', { granularity: 'sentence' }),
            processContent: jest.fn((blocks) => {
                const text = blocks[0].content;
                return {
                    sentences: text
                        .split('.')
                        .map((part) => part.trim())
                        .filter(Boolean)
                        .map((part) => ({ text: part + '.' })),
                };
            }),
            chapters: [{
                blocks: [(() => {
                    const text = overflowText();
                    return textBlock(text);
                })()],
            }],
            expectedCalls: [[overflowText()]],
        }),
    ])('flattenDocumentExportSentences $name', ({
        segmenter, processContent, chapters, expectedCalls,
    }) => {
        expectSentenceBudgetOverflow({
            chapters,
            processContent,
            segmenter,
            expectedCalls,
        });
    });

    test('flattenDocumentExportSentences allows many short raw segments when processContent merges them below the limit', () => {
        const merged = withRealProcessContent([{
            blocks: [textBlock('Hi! '.repeat(EXPORT_LIMITS.MAX_SENTENCES + 1))],
        }]);
        expect(merged.length).toBeLessThan(EXPORT_LIMITS.MAX_SENTENCES);
    });

    test('assertExportBounds enforces documented sentence and char limits', () => {
        const sentences = Array.from({ length: 3 }, (_, i) => ({
            text: 'x'.repeat(10),
        }));
        expect(() => assertExportBounds({
            indices: [0, 1, 2],
            sentences,
        })).not.toThrow();

        const tooMany = Array.from(
            { length: EXPORT_LIMITS.MAX_SENTENCES + 1 },
            () => ({ text: 'a' }),
        );
        expect(() => assertExportBounds({
            indices: tooMany.map((_, i) => i),
            sentences: tooMany,
        })).toThrow(/sentence/i);

        const long = [{ text: 'y'.repeat(EXPORT_LIMITS.MAX_CHARS + 1) }];
        expect(() => assertExportBounds({
            indices: [0],
            sentences: long,
        })).toThrow(/character|length|limit/i);
    });

    test('safe filenames strip unsafe characters and stay bounded', () => {
        // Same allowlist as overlay sentence save: letters, digits, space, _-
        expect(safeExportBasename('My Article: "Hello"/World?')).toBe(
            'My Article_ _Hello__World_',
        );
        expect(safeExportBasename('')).toBe('kokoro');
        expect(safeExportBasename('Моја књига: море')).toBe('Моја књига_ море');
        expect(safeExportBasename('C\u030carobna šuma')).toBe('Čarobna šuma');
        const long = safeExportBasename('𠀀'.repeat(90));
        expect(new Blob([long]).size).toBe(200);
        expect(long.isWellFormed?.() ?? true).toBe(true);
        expect(safeExportBasename('a'.repeat(200)).length).toBeLessThanOrEqual(90);
    });

    test('buildExportFilename encodes scope and optional part numbers', () => {
        expect(buildExportFilename({
            title: 'Demo',
            scope: EXPORT_SCOPE.SENTENCE,
            extension: 'wav',
            sentenceNumber: 3,
        })).toBe('Demo-sentence-3.wav');
        expect(buildExportFilename({
            title: 'Demo',
            scope: EXPORT_SCOPE.ARTICLE,
            extension: 'wav',
        })).toBe('Demo-article.wav');
        expect(buildExportFilename({
            title: 'Demo',
            scope: EXPORT_SCOPE.CHAPTER,
            extension: 'mp3',
            partIndex: 2,
            partCount: 5,
        })).toBe('Demo-chapter-part-02-of-05.mp3');
    });

    test('local backends export WAV; FastAPI exports MP3; packaging never merges MP3', () => {
        expect(exportAudioFormat('mediapipe')).toBe('wav');
        expect(exportAudioFormat('onnx')).toBe('wav');
        expect(exportAudioFormat('fastapi')).toBe('mp3');
        expect(exportPackaging('mediapipe', EXPORT_SCOPE.ARTICLE)).toBe('merged-wav');
        expect(exportPackaging('onnx', EXPORT_SCOPE.CHAPTER)).toBe('merged-wav');
        expect(exportPackaging('fastapi', EXPORT_SCOPE.ARTICLE)).toBe('separate-files');
        expect(exportPackaging('fastapi', EXPORT_SCOPE.ARTICLE, true)).toBe('merged-wav');
        expect(exportPackaging('fastapi', EXPORT_SCOPE.SENTENCE)).toBe('single');
        expect(exportPackaging('mediapipe', EXPORT_SCOPE.SENTENCE)).toBe('single');
    });
});

describe('WAV merge helpers (#197)', () => {
    test('readWavPcm16Mono extracts PCM and rejects corrupt headers', () => {
        const buf = encodeTinyWav(48);
        const parsed = readWavPcm16Mono(buf);
        expect(parsed.sampleRateHz).toBe(24000);
        expect(parsed.channels).toBe(1);
        expect(parsed.bitsPerSample).toBe(16);
        expect(parsed.pcmInt16.length).toBe(48);

        expect(() => readWavPcm16Mono(new ArrayBuffer(8))).toThrow(/RIFF|WAVE|WAV/i);
    });

    test('mergeMonoPcm16Wavs concatenates PCM in order without MP3 concat', () => {
        const a = encodeTinyWav(24);
        const b = encodeTinyWav(16);
        const merged = mergeMonoPcm16Wavs([a, b]);
        const parsed = readWavPcm16Mono(merged.buffer);
        expect(parsed.pcmInt16.length).toBe(40);
        expect(parsed.sampleRateHz).toBe(24000);
    });

    test('merge refuses mismatched sample rates and oversize PCM', () => {
        const a = encodeTinyWav(8, 24000);
        const b = encodeTinyWav(8, 16000);
        expect(() => mergeMonoPcm16Wavs([a, b])).toThrow(/sample rate/i);

        const hugeCount = EXPORT_LIMITS.MAX_PCM_SAMPLES + 1;
        // Avoid allocating a real huge buffer: stub via two parts whose
        // declared lengths would exceed the limit when summed.
        const small = encodeTinyWav(8);
        expect(() => mergeMonoPcm16Wavs([small, small], {
            maxPcmSamples: 10,
        })).toThrow(/limit|too long|samples/i);
    });
});

describe('runScopedAudioExport orchestration (#197)', () => {
    test('merged local export downloads one ordered WAV and reports progress', async () => {
        const sentences = [
            { text: 'One.' },
            { text: 'Two.' },
            { text: 'Three.' },
        ];
        const progress = [];
        const releases = [];
        let savedBlob = null;
        let savedName = null;

        await runScopedAudioExport({
            scope: EXPORT_SCOPE.ARTICLE,
            currentIndex: 0,
            sentences,
            backend: 'mediapipe',
            title: 'Story',
            fetchAudioBytes: async (index) => {
                const bytes = encodeTinyWav(10 + index);
                const release = jest.fn();
                releases.push(release);
                return {
                    bytes,
                    contentType: 'audio/wav',
                    release,
                };
            },
            downloadFile: async ({ blob, bytes, filename, release }) => {
                savedBlob = blob;
                savedName = filename;
                const copy = bytes instanceof Uint8Array
                    ? bytes
                    : new Uint8Array(bytes);
                savedBlob._testBytes = copy;
                release();
            },
            onProgress: (p) => progress.push(p),
        });

        expect(savedName).toBe('Story-article.wav');
        expect(savedBlob.type).toBe('audio/wav');
        const parsed = readWavPcm16Mono(savedBlob._testBytes.buffer.slice(
            savedBlob._testBytes.byteOffset,
            savedBlob._testBytes.byteOffset + savedBlob._testBytes.byteLength,
        ));
        expect(parsed.pcmInt16.length).toBe(10 + 11 + 12);
        expect(progress.some(p => p.phase === 'synthesize')).toBe(true);
        expect(progress.some(p => p.phase === 'download')).toBe(true);
        expect(progress.at(-1).completed).toBe(3);
        expect(releases.every(r => r.mock.calls.length >= 1)).toBe(true);
    });

    test('merged chapter export uses chapter filename', async () => {
        const sentences = [{ text: 'A' }, { text: 'B' }];
        let savedName = null;
        await runScopedAudioExport({
            scope: EXPORT_SCOPE.CHAPTER,
            currentIndex: 0,
            sentences,
            backend: 'onnx',
            title: 'Ch',
            fetchAudioBytes: async (index) => ({
                bytes: encodeTinyWav(12 + index * 2),
                contentType: 'audio/wav',
                release: () => {},
            }),
            downloadFile: async ({ filename, release }) => {
                savedName = filename;
                release();
            },
        });
        expect(savedName).toBe('Ch-chapter.wav');
    });

    test('FastAPI multi-scope downloads separate MP3 parts (never concatenated)', async () => {
        const sentences = [{ text: 'A' }, { text: 'B' }, { text: 'C' }];
        const downloads = [];
        await runScopedAudioExport({
            scope: EXPORT_SCOPE.ARTICLE,
            currentIndex: 0,
            sentences,
            backend: 'fastapi',
            title: 'Remote',
            fetchAudioBytes: async (index) => ({
                bytes: encodeValidMp3Frame(0x20 + index),
                contentType: 'audio/mpeg',
                release: () => {},
            }),
            downloadFile: async ({ bytes, filename, folder, release }) => {
                const view = bytes instanceof Uint8Array
                    ? bytes
                    : new Uint8Array(bytes);
                downloads.push({ filename, folder, length: view.length, byte4: view[4] });
                release();
            },
        });
        expect(downloads.map(d => d.filename)).toEqual([
            'Remote-article-part-01-of-03.mp3',
            'Remote-article-part-02-of-03.mp3',
            'Remote-article-part-03-of-03.mp3',
        ]);
        expect(downloads[0].folder).toMatch(/^Remote-article-\d{4}-\d\d-\d\d-\d{6}$/);
        expect(new Set(downloads.map(d => d.folder)).size).toBe(1);
        expect(downloads.every(d => d.length === 417)).toBe(true);
        expect(downloads.map(d => d.byte4)).toEqual([0x20, 0x21, 0x22]);
    });

    test('the PCM of the server becomes one WAV in order (#412)', async () => {
        const pcm = [[1, 2], [3], [4, -5]];
        const downloads = [];
        const result = await runScopedAudioExport({
            scope: EXPORT_SCOPE.ARTICLE,
            currentIndex: 0,
            sentences: [{ text: 'A' }, { text: 'B' }, { text: 'C' }],
            backend: 'fastapi',
            isOneFile: true,
            title: 'Remote',
            fetchAudioBytes: async (index) => ({
                bytes: wavFromServerPcm({
                    bytes: new Int16Array(pcm[index]).buffer, contentType: 'audio/pcm',
                }),
                contentType: 'audio/wav',
            }),
            downloadFile: async (file) => { downloads.push(file); },
        });
        expect(result).toEqual({ packaging: 'merged-wav', format: 'wav', files: 1 });
        expect(downloads.map(({ filename, folder }) => [filename, folder])).toEqual([['Remote-article.wav', undefined]]);
        const { sampleRateHz, pcmInt16 } = readWavPcm16Mono(downloads[0].bytes.buffer);
        expect([sampleRateHz, [...pcmInt16]]).toEqual([24000, [1, 2, 3, 4, -5]]);
    });

    test('one WAV file has the pauses of the player, but none at its end (#413)', async () => {
        const save = async (sentences, unreadable = []) => {
            let bytes;
            await runScopedAudioExport({
                scope: EXPORT_SCOPE.ARTICLE, currentIndex: 0, sentences, backend: 'onnx', title: 'T',
                pauseAfterMs: index => pauseAfterSentence(sentences, index, 'short'),
                fetchAudioBytes: async index => (unreadable.includes(index) ? null : {
                    bytes: encodeTinyWav(240), contentType: 'audio/wav',
                }),
                downloadFile: async (file) => { bytes = file.bytes; },
            });
            return readWavPcm16Mono(bytes.buffer).pcmInt16;
        };
        const sentences = [
            { text: 'Title', blockIndex: 0, isHeading: true }, { text: 'A', blockIndex: 1 },
            { text: 'B', blockIndex: 1 }, { text: 'C', blockIndex: 2 },
        ];
        const samples = await save(sentences);
        expect(samples).toHaveLength(4 * 240 + 24 * (600 + 300));
        expect(samples.subarray(240, 240 + 24 * 600).every(sample => sample === 0)).toBe(true);
        // "B" cannot be read: the pause after its paragraph stays, one for both.
        expect(await save(sentences, [2])).toHaveLength(3 * 240 + 24 * (600 + 300));
        expect(await save(sentences, [0, 3])).toHaveLength(2 * 240);
    });

    test('a pause counts for the length limit (#413)', async () => {
        const sentences = [{ text: 'A', blockIndex: 0 }, { text: 'B', blockIndex: 1 }];
        await expect(runScopedAudioExport({
            scope: EXPORT_SCOPE.ARTICLE, currentIndex: 0, sentences, backend: 'onnx', title: 'T',
            maxPcmSamples: 480 + 24 * 299, pauseAfterMs: () => 300,
            fetchAudioBytes: async () => ({ bytes: encodeTinyWav(240) }),
            downloadFile: jest.fn(),
        })).rejects.toThrow(/too long/);
    });

    test.each([
        ['an odd number of bytes', 'audio/pcm', [1, 2, 3], /odd number/],
        ['no bytes', 'audio/pcm', [], /no audio/],
        ['an error text', 'application/json', [0x7B, 0x7D], /no PCM audio \(got application\/json\)/],
        ['MP3', 'audio/mpeg', [0xFF, 0xF3, 0, 0], /no PCM audio/],
        ['no Content-Type', '', [1, 2], /no Content-Type/],
        ['a WAV file', 'audio/pcm', [...'RIFF1234'].map(letter => letter.charCodeAt(0)), /another audio format/],
        ['an MP3 file with a tag', 'audio/pcm', [...'ID3x'].map(letter => letter.charCodeAt(0)), /another audio format/],
    ])('%s is not saved as PCM (#412)', (_name, contentType, bytes, message) => {
        expect(() => wavFromServerPcm({ bytes: new Uint8Array(bytes), contentType })).toThrow(message);
    });

    test('one MP3 file gets no folder, so the browser asks where to save it', async () => {
        const folders = [];
        await runScopedAudioExport({
            scope: EXPORT_SCOPE.ARTICLE,
            currentIndex: 0,
            sentences: [{ text: 'Only one' }],
            backend: 'fastapi',
            title: 'Remote',
            fetchAudioBytes: async () => ({
                bytes: encodeValidMp3Frame(), contentType: 'audio/mpeg',
            }),
            downloadFile: async ({ folder, release }) => { folders.push(folder); release(); },
        });
        expect(folders).toEqual(['']);
    });

    test('the export folder name is safe, short and has the local time', () => {
        const now = new Date(2026, 0, 5, 7, 8, 9);
        expect(buildExportFolderName({ title: 'A/B: "c"', scope: 'document', now }))
            .toBe('A_B_ _c_-document-2026-01-05-070809');
        expect(buildExportFolderName({ title: 'x'.repeat(200), scope: 'document', now }))
            .toHaveLength(40 + '-document-2026-01-05-070809'.length);
        expect(buildExportFolderName({ title: '', scope: 'chapter', now }))
            .toBe('kokoro-chapter-2026-01-05-070809');
    });

    test('FastAPI export rejects WAV Content-Type and non-MP3 bytes', async () => {
        await expect(runScopedAudioExport({
            scope: EXPORT_SCOPE.SENTENCE,
            currentIndex: 0,
            sentences: [{ text: 'X' }],
            backend: 'fastapi',
            title: 'Bad',
            fetchAudioBytes: async () => ({
                bytes: encodeTinyWav(16),
                contentType: 'audio/wav',
                release: () => {},
            }),
            downloadFile: async () => {
                throw new Error('should not download');
            },
        })).rejects.toThrow(/Content-Type|non-MP3/i);

        await expect(runScopedAudioExport({
            scope: EXPORT_SCOPE.SENTENCE,
            currentIndex: 0,
            sentences: [{ text: 'X' }],
            backend: 'fastapi',
            title: 'BadBytes',
            fetchAudioBytes: async () => ({
                bytes: Uint8Array.from(Buffer.from('<html>nope</html>')).buffer,
                contentType: 'audio/mpeg',
                release: () => {},
            }),
            downloadFile: async () => {
                throw new Error('should not download');
            },
        })).rejects.toThrow(/MPEG|frame|ID3|non-MP3/i);
    });

    test('looksLikeMp3 requires a full MPEG Layer III frame (rejects ID3-only / truncated)', () => {
        expect(looksLikeMp3(encodeValidMp3Frame())).toBe(true);
        expect(looksLikeMp3(encodeValidMp3WithId3())).toBe(true);
        // Kokoro-FastAPI 24 kHz → MPEG-2 Layer III.
        expect(looksLikeMp3(encodeValidMpeg2Mp3Frame24k())).toBe(true);
        // Truncated MPEG-2 header only (review fixture prefix).
        expect(looksLikeMp3(Uint8Array.from([0xFF, 0xF3, 0x84, 0xC0]))).toBe(false);
        // Metadata-only / no Layer III frame.
        expect(looksLikeMp3(encodeFakeMp3('x'))).toBe(false);
        // Sync word without a complete frame payload.
        expect(looksLikeMp3(Uint8Array.from([0xFF, 0xFB, 0x90, 0x00]))).toBe(false);
        // Free bitrate / invalid bitrate index 0.
        const freeBitrate = new Uint8Array(417);
        freeBitrate[0] = 0xFF;
        freeBitrate[1] = 0xFB;
        freeBitrate[2] = 0x00;
        freeBitrate[3] = 0x00;
        expect(looksLikeMp3(freeBitrate)).toBe(false);
        expect(looksLikeMp3(encodeTinyWav(8))).toBe(false);
        expect(looksLikeMp3(Uint8Array.from([0x00, 0x01]))).toBe(false);
    });

    test('export path accepts Kokoro 24 kHz MPEG-2 Layer III MP3 parts', async () => {
        let downloaded = false;
        await runScopedAudioExport({
            scope: EXPORT_SCOPE.SENTENCE,
            currentIndex: 0,
            sentences: [{ text: 'kokoro-24k' }],
            backend: 'fastapi',
            title: 'Kokoro24k',
            fetchAudioBytes: async () => ({
                bytes: encodeValidMpeg2Mp3Frame24k(0x2A),
                contentType: 'audio/mpeg',
                release: () => {},
            }),
            downloadFile: async ({ bytes, release }) => {
                const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
                expect(view[0]).toBe(0xFF);
                expect(view[1]).toBe(0xF3);
                expect(view.length).toBe(192);
                downloaded = true;
                release();
            },
        });
        expect(downloaded).toBe(true);
    });

    test('export path rejects ID3-only and truncated MPEG headers labelled as audio/mpeg', async () => {
        await expect(runScopedAudioExport({
            scope: EXPORT_SCOPE.SENTENCE,
            currentIndex: 0,
            sentences: [{ text: 'meta' }],
            backend: 'fastapi',
            title: 'Id3Only',
            fetchAudioBytes: async () => ({
                bytes: encodeFakeMp3('no-frame'),
                contentType: 'audio/mpeg',
                release: () => {},
            }),
            downloadFile: async () => {
                throw new Error('should not download');
            },
        })).rejects.toThrow(/MPEG|frame|ID3|non-MP3/i);

        await expect(runScopedAudioExport({
            scope: EXPORT_SCOPE.SENTENCE,
            currentIndex: 0,
            sentences: [{ text: 'short' }],
            backend: 'fastapi',
            title: 'Trunc',
            fetchAudioBytes: async () => ({
                bytes: Uint8Array.from([0xFF, 0xFB, 0x90, 0x00, 0x01, 0x02]),
                contentType: 'audio/mpeg',
                release: () => {},
            }),
            downloadFile: async () => {
                throw new Error('should not download');
            },
        })).rejects.toThrow(/MPEG|frame|truncated|non-MP3/i);

        let downloaded = false;
        await runScopedAudioExport({
            scope: EXPORT_SCOPE.SENTENCE,
            currentIndex: 0,
            sentences: [{ text: 'ok' }],
            backend: 'fastapi',
            title: 'Good',
            fetchAudioBytes: async () => ({
                bytes: encodeValidMp3WithId3(),
                contentType: 'audio/mpeg',
                release: () => {},
            }),
            downloadFile: async ({ release }) => {
                downloaded = true;
                release();
            },
        });
        expect(downloaded).toBe(true);
    });

    test('WAV merge stops when running PCM budget would be exceeded', async () => {
        const sentences = [{ text: 'A' }, { text: 'B' }];
        let fetchCount = 0;
        const releases = [];
        await expect(runScopedAudioExport({
            scope: EXPORT_SCOPE.ARTICLE,
            currentIndex: 0,
            sentences,
            backend: 'mediapipe',
            title: 'Huge',
            maxPcmSamples: 20,
            fetchAudioBytes: async () => {
                fetchCount += 1;
                const release = jest.fn();
                releases.push(release);
                return {
                    bytes: encodeTinyWav(12),
                    contentType: 'audio/wav',
                    release,
                };
            },
            downloadFile: async () => {
                throw new Error('should not download');
            },
        })).rejects.toThrow(/PCM limit|too long/i);
        expect(fetchCount).toBe(2);
        expect(releases.every(r => r.mock.calls.length >= 1)).toBe(true);
    });

    test('single-chunk WAV export also enforces the PCM sample cap', async () => {
        await expect(runScopedAudioExport({
            scope: EXPORT_SCOPE.SENTENCE,
            currentIndex: 0,
            sentences: [{ text: 'Solo' }],
            backend: 'onnx',
            title: 'One',
            maxPcmSamples: 4,
            fetchAudioBytes: async () => ({
                bytes: encodeTinyWav(16),
                contentType: 'audio/wav',
                release: jest.fn(),
            }),
            downloadFile: async () => {
                throw new Error('should not download');
            },
        })).rejects.toThrow(/PCM limit|too long/i);
    });

    test('abort during pending MP3 download rejects and does not report success', async () => {
        const controller = new AbortController();
        let resolveDownload;
        const downloadStarted = new Promise(resolve => { resolveDownload = resolve; });
        const run = runScopedAudioExport({
            scope: EXPORT_SCOPE.SENTENCE,
            currentIndex: 0,
            sentences: [{ text: 'final' }],
            backend: 'fastapi',
            title: 'AbortDl',
            signal: controller.signal,
            fetchAudioBytes: async () => ({
                bytes: encodeValidMpeg2Mp3Frame24k(),
                contentType: 'audio/mpeg',
                release: () => {},
            }),
            downloadFile: async () => {
                resolveDownload();
                await new Promise(() => {}); // never settles unless cancelled path wins
            },
        });
        await downloadStarted;
        controller.abort();
        await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('abort during pending WAV download rejects after downloadFile returns', async () => {
        const controller = new AbortController();
        const run = runScopedAudioExport({
            scope: EXPORT_SCOPE.SENTENCE,
            currentIndex: 0,
            sentences: [{ text: 'wav' }],
            backend: 'mediapipe',
            title: 'AbortWav',
            signal: controller.signal,
            fetchAudioBytes: async () => ({
                bytes: encodeTinyWav(32),
                contentType: 'audio/wav',
                release: () => {},
            }),
            downloadFile: async () => {
                controller.abort();
            },
        });
        await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('isSessionValid abort stops further chunk fetches after a reload fence', async () => {
        const sentences = [{ text: 'A' }, { text: 'B' }, { text: 'C' }];
        let generation = 1;
        let fetchCount = 0;
        await expect(runScopedAudioExport({
            scope: EXPORT_SCOPE.ARTICLE,
            currentIndex: 0,
            sentences,
            backend: 'mediapipe',
            title: 'Fence',
            isSessionValid: () => generation === 1,
            fetchAudioBytes: async () => {
                fetchCount += 1;
                if (fetchCount === 1) generation = 2; // simulate chapter reload
                return {
                    bytes: encodeTinyWav(8),
                    contentType: 'audio/wav',
                    release: () => {},
                };
            },
            downloadFile: async () => {
                throw new Error('should not download');
            },
        })).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchCount).toBe(1);
    });

    test('cancel mid-export stops further downloads and releases resources', async () => {
        const sentences = [{ text: 'A' }, { text: 'B' }, { text: 'C' }];
        const controller = new AbortController();
        const releases = [];
        const downloads = [];
        let fetchCount = 0;

        const run = runScopedAudioExport({
            scope: EXPORT_SCOPE.ARTICLE,
            currentIndex: 0,
            sentences,
            backend: 'mediapipe',
            title: 'CancelMe',
            signal: controller.signal,
            fetchAudioBytes: async () => {
                fetchCount += 1;
                if (fetchCount === 2) controller.abort();
                const release = jest.fn();
                releases.push(release);
                return {
                    bytes: encodeTinyWav(8),
                    contentType: 'audio/wav',
                    release,
                };
            },
            downloadFile: async ({ release, filename }) => {
                downloads.push(filename);
                release();
            },
        });

        await expect(run).rejects.toMatchObject({ name: 'AbortError' });
        expect(downloads).toHaveLength(0);
        expect(releases.every(r => r.mock.calls.length >= 1)).toBe(true);
        expect(fetchCount).toBeLessThan(3);
    });

    test('failed chunk surfaces a clear error; caller releases before throw', async () => {
        const release = jest.fn();
        await expect(runScopedAudioExport({
            scope: EXPORT_SCOPE.SENTENCE,
            currentIndex: 0,
            sentences: [{ text: 'X' }],
            backend: 'mediapipe',
            title: 'Fail',
            fetchAudioBytes: async () => {
                // Pins created inside fetchAudioBytes must be released before
                // rethrowing — the orchestrator never received the lease.
                release();
                throw new Error('synthesis failed');
            },
            downloadFile: async () => {
                throw new Error('should not download');
            },
        })).rejects.toThrow(/synthesis failed/);
        expect(release).toHaveBeenCalled();
    });

    test('EXPORT_LIMITS are documented positive integers', () => {
        expect(EXPORT_LIMITS.MAX_SENTENCES).toBeGreaterThan(0);
        expect(EXPORT_LIMITS.MAX_CHARS).toBeGreaterThan(0);
        expect(EXPORT_LIMITS.MAX_PCM_SAMPLES).toBeGreaterThan(0);
        expect(EXPORT_LIMITS.MAX_CONCURRENCY).toBe(1);
        expect(EXPORT_LIMITS.MAX_OUTSTANDING_DOWNLOADS).toBe(1);
    });
});
