/** @jest-environment jsdom */
import { webcrypto } from 'crypto';
import { TextDecoder } from 'util';

global.TextDecoder = TextDecoder;
Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const mockExtractPdfPageBlocks = jest.fn();
const mockDestroyPdfSession = jest.fn(async (session) => {
    if (session) session._destroyed = true;
});
const mockCreatedSessions = [];
let mockHangNextPdfOpen = false;

jest.mock('pdf.min.mjs', () => ({
    getDocument: jest.fn(),
    GlobalWorkerOptions: {},
}), { virtual: true });

jest.mock('../pdf-reader.js', () => {
    const actual = jest.requireActual('../pdf-reader.js');
    return {
        ...actual,
        extractPdfPageBlocks: (...args) => mockExtractPdfPageBlocks(...args),
        destroyPdfSession: (...args) => mockDestroyPdfSession(...args),
        createPdfLoadingSession: () => {
            let resolveOpen;
            const openGate = new Promise((resolve) => { resolveOpen = resolve; });
            const hang = mockHangNextPdfOpen;
            mockHangNextPdfOpen = false;
            const session = {
                _destroyed: false,
                _hang: hang,
                streamReader: null,
                pdf: { numPages: 3 },
                resolveOpen,
                attachStreamReader(reader) { this.streamReader = reader || null; },
                async open() {
                    if (this._hang) await openGate;
                    return this.pdf;
                },
                async destroy() { this._destroyed = true; },
            };
            mockCreatedSessions.push(session);
            return session;
        },
        assertPdfHasExtractableText: jest.fn(async () => ({ firstTextPage: 1 })),
    };
});

function mountReaderDOM() {
    document.body.innerHTML = `
        <div id="filePickerOverlay" style="display:block"></div>
        <div id="dropZone"></div>
        <input id="fileInput" type="file">
        <div id="file-name-display"></div>
        <input id="scanDocumentHeadings" type="checkbox">
        <button id="openAnotherDocument" type="button"></button>
        <button id="cancelDocumentPicker" type="button" hidden></button>
        <div id="resumeBanner" hidden>
            <p id="resumeBannerText"></p>
            <button id="resumeReading" type="button"></button>
            <button id="startOverReading" type="button"></button>
            <button id="clearReadingProgress" type="button"></button>
        </div>
        <div id="bookmarksPanel" hidden>
            <button id="addBookmark" type="button"></button>
            <ul id="bookmarkList"></ul>
            <button id="clearBookmarks" type="button" hidden></button>
        </div>
        <div id="errorMsg" style="display:none"></div>
        <div id="chapterError" role="alert" hidden></div>
        <div id="loadingStatus" style="display:none"></div>
        <div id="chapterList"></div>
        <iframe id="playerFrame"></iframe>
        <div id="sidebar"></div>
        <div class="app-container"></div>
        <button id="prevChapter"></button>
        <button id="nextChapter"></button>
        <button id="toggleSidebar"></button>
        <button id="showSidebarBtn"></button>
    `;
}

describe('PDF blank page selection while playing', () => {
    let readers;
    let messages;

    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        mockCreatedSessions.length = 0;
        mockHangNextPdfOpen = false;
        mountReaderDOM();
        readers = [];
        messages = [];
        URL.revokeObjectURL = jest.fn();
        mockExtractPdfPageBlocks.mockImplementation(async (_pdf, pageNumber) => {
            if (pageNumber === 2) {
                throw new Error(
                    'This PDF page has no extractable text. Scanned or image-only ' +
                    'PDFs are not supported without OCR.');
            }
            return [{
                type: 'paragraph',
                content: 'Page ' + pageNumber + ' text.',
                html: 'Page ' + pageNumber + ' text.',
                ids: [],
            }];
        });
        global.browser = {
            tabs: { getCurrent: jest.fn(async () => ({ id: 55 })) },
            runtime: {
                onMessage: { addListener: jest.fn() },
                getURL: jest.fn((path) => path),
            },
            storage: {
                local: {
                    get: jest.fn(async (defaults = {}) => (
                        typeof defaults === 'object' && defaults ? { ...defaults } : {}
                    )),
                    remove: jest.fn(async () => {}),
                    set: jest.fn(async () => {}),
                },
                sync: { get: jest.fn(async () => ({
                    ttsBackend: 'mediapipe',
                    mediaPipeVariant: 'cpu',
                    localVoice: 'af_heart',
                    autoplayReader: true,
                })) },
            },
        };
        global.FileReader = class {
            static LOADING = 1;
            constructor() {
                this.readyState = 0;
                readers.push(this);
            }
            readAsArrayBuffer() {
                this.readyState = 1;
            }
            abort() {
                this.readyState = 2;
                this.onabort?.();
            }
            succeed(buffer = new ArrayBuffer(8)) {
                this.result = buffer;
                this.readyState = 2;
                this.onload?.({ target: this });
            }
        };
        global.JSZip = require('jszip');
        global.ePub = jest.fn(() => {
            throw new Error('EPUB unused in PDF blank-page test');
        });
        document.getElementById('playerFrame').contentWindow.postMessage =
            jest.fn((value, origin) => messages.push({ value, origin }));
        require('../reader.js');
    });

    function selectPdf(name = 'mixed.pdf') {
        const input = document.getElementById('fileInput');
        Object.defineProperty(input, 'files', {
            configurable: true,
            value: [{ name, type: 'application/pdf', size: 128 }],
        });
        input.dispatchEvent(new Event('change'));
        return readers[readers.length - 1];
    }

    function latestPlayerContent() {
        const writes = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .filter((value) => Array.isArray(value?.pendingContent));
        return writes[writes.length - 1];
    }

    function acknowledgeCurrentChapter() {
        const latest = latestPlayerContent();
        const frame = document.getElementById('playerFrame');
        window.dispatchEvent(new MessageEvent('message', {
            data: {
                type: 'KOKORO_READER_RELOAD_READY',
                revision: latest.pendingReaderReloadRevision,
                readerSessionId: latest.pendingReaderSessionId,
            },
            source: frame.contentWindow,
        }));
        return latest;
    }

    async function requestDocumentExport(requestId, revision, readerSessionId) {
        const frame = document.getElementById('playerFrame');
        window.dispatchEvent(new MessageEvent('message', {
            data: {
                type: 'KOKORO_EXPORT_DOCUMENT_REQUEST',
                requestId,
                revision,
                readerSessionId,
            },
            source: frame.contentWindow,
            origin: window.location.origin,
        }));
        for (let i = 0; i < 40 && !messages.some((entry) =>
            entry.value?.type === 'KOKORO_EXPORT_DOCUMENT_RESPONSE' &&
                entry.value.requestId === requestId); i++) {
            await tick();
        }
        return messages.find((entry) =>
            entry.value?.type === 'KOKORO_EXPORT_DOCUMENT_RESPONSE' &&
                entry.value.requestId === requestId)?.value;
    }

    async function openMixedPdf() {
        selectPdf().succeed();
        for (let i = 0; i < 40 && document.querySelectorAll('.playable-chapter').length < 3; i++) {
            await tick();
        }
        expect(document.querySelectorAll('.playable-chapter')).toHaveLength(3);
        for (let i = 0; i < 40 && !latestPlayerContent()?.pendingContent?.length; i++) {
            await tick();
        }
        const first = latestPlayerContent();
        expect(first.pendingContent.map((b) => b.content)).toEqual(['Page 1 text.']);
        expect(first.pendingAutoplay).toBe(true);
        return first;
    }

    test('text → blank → text stops prior playback and clears the player on blank', async () => {
        await openMixedPdf();
        messages.length = 0;
        browser.storage.local.set.mockClear();

        const chapters = [...document.querySelectorAll('.playable-chapter')];
        chapters[1].click();
        for (let i = 0; i < 40 &&
            !document.getElementById('chapterError').textContent.includes('no extractable text');
            i++) {
            await tick();
        }
        expect(document.getElementById('chapterError').hidden).toBe(false);
        expect(document.getElementById('chapterError').textContent)
            .toMatch(/no extractable text/i);
        // Not the pause of Close, which would also keep page 3 silent (#377).
        const sent = messages.map((entry) => entry.value);
        expect(sent).toContain('STOP_KOKORO_CHAPTER');
        expect(sent).not.toContain('PAUSE_KOKORO_PLAYER');

        const blankPublish = latestPlayerContent();
        expect(blankPublish.pendingContent).toEqual([]);
        expect(blankPublish.pendingAutoplay).toBe(false);

        messages.length = 0;
        browser.storage.local.set.mockClear();
        chapters[2].click();
        for (let i = 0; i < 40 && !latestPlayerContent()?.pendingContent?.length; i++) {
            await tick();
        }
        const page3 = latestPlayerContent();
        expect(page3.pendingContent.map((b) => b.content)).toEqual(['Page 3 text.']);
        expect(page3.pendingAutoplay).toBe(true);
        expect(document.getElementById('chapterError').hidden).toBe(true);
    });

    test('entire-document export returns readable PDF pages and skips blank ones', async () => {
        const first = await openMixedPdf();
        acknowledgeCurrentChapter();
        messages.length = 0;

        const response = await requestDocumentExport(
            'pdf-doc-1',
            first.pendingReaderReloadRevision,
            first.pendingReaderSessionId,
        );

        expect(response).toEqual(expect.objectContaining({ ok: true }));
        expect(response.title).toBe('mixed.pdf');
        expect(response.chapters.map((chapter) => chapter.label)).toEqual([
            'mixed.pdf · page 1',
            'mixed.pdf · page 3',
        ]);
        expect(response.chapters[0].blocks[0].content).toBe('Page 1 text.');
        expect(response.chapters[1].blocks[0].content).toBe('Page 3 text.');
    });

    test('entire-document export enforces the collection character budget during PDF collection', async () => {
        const first = await openMixedPdf();
        acknowledgeCurrentChapter();
        messages.length = 0;
        mockExtractPdfPageBlocks.mockClear();
        mockExtractPdfPageBlocks.mockImplementation(async (_pdf, pageNumber) => [{
            type: 'paragraph',
            content: String(pageNumber).repeat(70_000),
            html: String(pageNumber).repeat(70_000),
            ids: [],
        }]);

        const response = await requestDocumentExport(
            'pdf-doc-budget',
            first.pendingReaderReloadRevision,
            first.pendingReaderSessionId,
        );

        expect(response).toEqual(expect.objectContaining({
            ok: false,
            error: expect.stringMatching(/character length limit/i),
        }));
        expect(mockExtractPdfPageBlocks).toHaveBeenCalledTimes(2);
    });

    test('stale blank-page error does not overwrite a newer successful page', async () => {
        await openMixedPdf();
        const chapters = [...document.querySelectorAll('.playable-chapter')];
        let releaseSync;
        const syncGate = new Promise((resolve) => { releaseSync = resolve; });
        browser.storage.sync.get.mockImplementation(async () => {
            await syncGate;
            return {
                ttsBackend: 'mediapipe',
                mediaPipeVariant: 'cpu',
                localVoice: 'af_heart',
                autoplayReader: true,
            };
        });

        chapters[1].click();
        for (let i = 0; i < 20; i++) await tick();
        chapters[2].click();
        for (let i = 0; i < 20; i++) await tick();
        releaseSync();

        for (let i = 0; i < 50 &&
            !latestPlayerContent()?.pendingContent?.some((b) => b.content === 'Page 3 text.');
            i++) {
            await tick();
        }
        expect(latestPlayerContent().pendingContent.map((b) => b.content))
            .toEqual(['Page 3 text.']);
        for (let i = 0; i < 20; i++) await tick();
        expect(document.getElementById('chapterError').hidden).toBe(true);
        expect(document.getElementById('chapterError').textContent)
            .not.toMatch(/no extractable text/i);
    });

    test('picker Cancel destroys a pending PDF loading session without replacing the active document',
        async () => {
            await openMixedPdf();
            const activeChapters = document.querySelectorAll('.playable-chapter').length;
            expect(activeChapters).toBe(3);
            mockDestroyPdfSession.mockClear();

            document.getElementById('openAnotherDocument').click();
            expect(document.getElementById('cancelDocumentPicker').hidden).toBe(false);

            mockHangNextPdfOpen = true;
            selectPdf('pending.pdf').succeed();
            for (let i = 0; i < 40 && mockCreatedSessions.length < 2; i++) await tick();
            expect(mockCreatedSessions.length).toBeGreaterThanOrEqual(2);
            const pending = mockCreatedSessions[mockCreatedSessions.length - 1];
            expect(pending._hang).toBe(true);
            expect(pending._destroyed).toBe(false);

            document.getElementById('cancelDocumentPicker').click();
            for (let i = 0; i < 40 && mockDestroyPdfSession.mock.calls.length === 0; i++) {
                await tick();
            }
            expect(mockDestroyPdfSession).toHaveBeenCalled();
            expect(pending._destroyed).toBe(true);
            expect(document.querySelectorAll('.playable-chapter')).toHaveLength(3);
            expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
            expect(latestPlayerContent().pendingContent.map((b) => b.content))
                .toEqual(['Page 1 text.']);
        });
});
