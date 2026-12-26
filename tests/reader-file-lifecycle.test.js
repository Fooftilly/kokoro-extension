/** @jest-environment jsdom */
import { webcrypto } from 'crypto';
import { TextDecoder, TextEncoder } from 'util';
import { MAX_EPUB_EXPORT_SECTION_BYTES } from '../document-export-limits.js';

global.TextDecoder = TextDecoder;
Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function documentWithText(text) {
    return new DOMParser().parseFromString('<html><body><p>' + text + '</p></body></html>', 'text/html');
}

function createArchiveStream(read, markup = null) {
    const listeners = new Map();
    let paused = false;
    const stream = {
        on(event, listener) {
            listeners.set(event, listener);
            return stream;
        },
        emit(event, value) {
            listeners.get(event)(value);
        },
        resume: jest.fn(() => {
            if (!read) return;
            void read().then(doc => {
                if (paused) return;
                stream.emit('data', new TextEncoder().encode(
                    markup ?? new XMLSerializer().serializeToString(doc)));
                stream.emit('end');
            }, error => {
                if (!paused) stream.emit('error', error);
            });
        }),
        pause: jest.fn(() => { paused = true; }),
    };
    return stream;
}

function createMockArchive(sections) {
    return {
        createUrl: jest.fn(async src => 'blob:' + src),
        urlCache: {},
        zip: {
            file: jest.fn(path => {
                const section = sections.find(item => item.href === path);
                return section && {
                    internalStream: () => createArchiveStream(() => section.load()),
                };
            }),
        },
        handleResponse: jest.fn(markup =>
            new DOMParser().parseFromString(markup, 'application/xhtml+xml')),
    };
}

async function createDocxBuffer(paragraphs = '<w:p><w:r><w:t>Read this DOCX.</w:t></w:r></w:p>') {
    const JSZip = require('jszip');
    const zip = new JSZip();
    const mainType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
    const wordNs = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    zip.file('[Content_Types].xml', '<Types><Override PartName="/word/document.xml" ContentType="' + mainType + '"/></Types>');
    zip.file('word/document.xml', '<w:document xmlns:w="' + wordNs + '"><w:body>' +
        paragraphs + '</w:body></w:document>');
    return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
}
function createMockBook(label, ready = Promise.resolve()) {
    const names = ['start.xhtml', 'next.xhtml'];
    const sections = names.map((href, index) => ({
        href, url: href, index,
        load: jest.fn(async () => documentWithText(label + ' ' + href)),
        unload: jest.fn(),
    }));
    return {
        ready,
        open: jest.fn(async () => {}),
        destroy: jest.fn(),
        navigation: { toc: names.map((href, i) => ({
            label: label + ' ' + (i + 1), href,
        })) },
        spine: {
            length: 2,
            get: jest.fn(id => typeof id === 'number'
                ? sections[id] : sections.find(s => s.href === id)),
        },
        load: jest.fn(),
        resolve: href => '/' + href,
        archive: createMockArchive(sections),
        sections,
    };
}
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
describe('EPUB file read/parse lifecycle', () => {
    let readers;
    let books;
    let messages;

    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        mountReaderDOM();
        readers = [];
        books = [];
        messages = [];
        URL.revokeObjectURL = jest.fn();
        global.browser = {
            tabs: { getCurrent: jest.fn(async () => ({ id: 55 })) },
            runtime: { onMessage: { addListener: jest.fn() } },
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
                    autoplayReader: false,
                })) },
            },
        };
        global.FileReader = class {
            static LOADING = 1;
            constructor() {
                this.readyState = 0;
                readers.push(this);
            }
            readAsArrayBuffer(file) {
                this.file = file;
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
            fail(message) {
                this.error = new Error(message);
                this.readyState = 2;
                this.onerror?.();
            }
        };
        global.JSZip = require('jszip');
        global.ePub = jest.fn(() => {
            const book = books.shift();
            if (!book) throw new Error('Missing test EPUB instance');
            return book;
        });
        document.getElementById('playerFrame').contentWindow.postMessage =
            jest.fn(value => messages.push(value?.type === 'KOKORO_READER_RELOAD' ? value.type : value));
        require('../reader.js');
    });

    function latestPlayerReloadWrite() {
        const writes = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .filter(value => Number.isSafeInteger(value?.pendingReaderReloadRevision));
        return writes[writes.length - 1];
    }

    function latestPlayerReloadRevision() {
        return latestPlayerReloadWrite()?.pendingReaderReloadRevision;
    }

    function latestReaderSessionId() {
        return latestPlayerReloadWrite()?.pendingReaderSessionId;
    }

    function acknowledgeCurrentChapter({ revision, source, readerSessionId } = {}) {
        // Progress upserts share storage.local.set; find the latest player reload.
        const latestRevision = latestPlayerReloadRevision();
        expect(Number.isSafeInteger(latestRevision)).toBe(true);
        const sessionId = readerSessionId ?? latestReaderSessionId();
        expect(typeof sessionId).toBe('string');
        const frame = document.getElementById('playerFrame');
        window.dispatchEvent(new MessageEvent('message', {
            data: {
                type: 'KOKORO_READER_RELOAD_READY',
                revision: revision ?? latestRevision,
                readerSessionId: sessionId,
            },
            source: source === undefined ? frame.contentWindow : source,
        }));
        return revision ?? latestRevision;
    }

    function emitReadingProgress(blockIndex, { revision, source, sentenceIndex = 0 } = {}) {
        const frame = document.getElementById('playerFrame');
        window.dispatchEvent(new MessageEvent('message', {
            data: {
                type: 'KOKORO_READING_PROGRESS',
                blockIndex,
                sentenceIndex,
                revision: revision ?? latestPlayerReloadRevision(),
            },
            source: source === undefined ? frame.contentWindow : source,
            origin: window.location.origin,
        }));
    }

    async function expectPlainDocument(filename, expectedText) {
        for (let i = 0; i < 30 &&
            (!browser.storage.local.set.mock.calls.some(([value]) => value.pendingTitle === filename) ||
                document.getElementById('filePickerOverlay').style.display !== 'none');
            i++) await tick();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
        expect(document.getElementById('loadingStatus').style.display).toBe('none');
        expect(document.querySelectorAll('.chapter-item')).toHaveLength(1);
        expect(document.querySelector('.chapter-label').textContent).toBe(filename);
        const stored = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .find(value => value.pendingTitle === filename);
        expect(stored.pendingContent.map(block => block.content).join(' '))
            .toContain(expectedText);
        expect(messages).toContain('KOKORO_READER_RELOAD');
        return stored;
    }

    function selectFile(name, type = 'application/epub+zip') {
        const input = document.getElementById('fileInput');
        Object.defineProperty(input, 'files', {
            configurable: true,
            value: [{ name, type }],
        });
        input.dispatchEvent(new Event('change'));
        return readers[readers.length - 1];
    }

    async function expectLoaded(label) {
        for (let n = 0; n < 30 && messages.length === 0; n++) await tick();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
        expect(document.getElementById('loadingStatus').style.display).toBe('none');
        expect(document.querySelectorAll('.chapter-item')).toHaveLength(2);
        expect(browser.storage.local.set).toHaveBeenCalledWith(
            expect.objectContaining({ pendingTitle: label + ' 1' }));
        expect(messages).toContain('KOKORO_READER_RELOAD');
    }

    /** Custom EPUB mock with caller-supplied sections + TOC (export tests). */
    function createBookFromSections(sections, toc) {
        return {
            ready: Promise.resolve(),
            open: jest.fn(async () => {}),
            destroy: jest.fn(),
            navigation: { toc },
            spine: {
                length: sections.length,
                get: jest.fn(id => typeof id === 'number'
                    ? sections[id] : sections.find(s => s.href === id)),
            },
            load: jest.fn(),
            resolve: href => '/' + href,
            archive: createMockArchive(sections),
            sections,
        };
    }

    /** Capture KOKORO_EXPORT_DOCUMENT_RESPONSE posts from the reader. */
    function installDocumentExportListener({ trackMessages = false } = {}) {
        const frame = document.getElementById('playerFrame');
        const responses = [];
        frame.contentWindow.postMessage.mockImplementation((message) => {
            if (trackMessages) messages.push(
                message?.type === 'KOKORO_READER_RELOAD' ? message.type : message);
            if (message?.type === 'KOKORO_EXPORT_DOCUMENT_RESPONSE') {
                responses.push(message);
            }
        });
        return { frame, responses };
    }

    async function requestDocumentExport(requestId, revision, responses, {
        ticks = 40,
        readerSessionId = latestReaderSessionId(),
    } = {}) {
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
        for (let i = 0; i < ticks && responses.length === 0; i++) await tick();
        return responses;
    }

    /** Start export while section[0].load is held open (archive lifetime tests). */
    async function beginDeferredSectionExport(book, requestId, revision) {
        const exportLoad = deferred();
        book.sections[0].load.mockImplementationOnce(() => exportLoad.promise);
        const { responses } = installDocumentExportListener({
            trackMessages: true,
        });
        await requestDocumentExport(requestId, revision, responses, {
            ticks: 1,
        });
        for (let i = 0; i < 30 && book.sections[0].load.mock.calls.length === 0; i++) {
            await tick();
        }
        expect(book.sections[0].load).toHaveBeenCalled();
        return { exportLoad, responses };
    }

    async function openTwoChapterExportBook(filename) {
        const sections = [
            {
                href: 'c1.xhtml', url: 'c1.xhtml', index: 0,
                load: jest.fn(async () => documentWithText('One')),
                unload: jest.fn(),
            },
            {
                href: 'c2.xhtml', url: 'c2.xhtml', index: 1,
                load: jest.fn(async () => documentWithText('Two')),
                unload: jest.fn(),
            },
        ];
        const book = createBookFromSections(
            sections,
            [
                { label: 'One', href: 'c1.xhtml' },
                { label: 'Two', href: 'c2.xhtml' },
            ],
        );
        books.push(book);
        selectFile(filename).succeed();
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        const revision = acknowledgeCurrentChapter();
        sections[0].load.mockClear();
        sections[1].load.mockClear();
        return { book, sections, revision };
    }

    async function beginHeldDocumentExport(sections, revision, requestId) {
        const firstHold = deferred();
        sections[0].load.mockImplementationOnce(() => firstHold.promise);
        const { frame, responses } = installDocumentExportListener();
        await requestDocumentExport(requestId, revision, responses, { ticks: 1 });
        for (let i = 0; i < 30 && sections[0].load.mock.calls.length === 0; i++) {
            await tick();
        }
        expect(sections[0].load).toHaveBeenCalledTimes(1);
        return { firstHold, frame, responses };
    }

    async function openContinuousBookA() {
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'mediapipe', autoplayReader: false, continuousReader: true,
        });
        const source = createMockBook('Book A');
        books.push(source);
        selectFile('book.epub').succeed();
        await expectLoaded('Book A');
        acknowledgeCurrentChapter();
        return {
            source,
            frame: document.getElementById('playerFrame'),
            revision: browser.storage.local.set.mock.lastCall[0].pendingReaderReloadRevision,
        };
    }

    test('embedded player Close pauses playback and opens the picker without losing the book', async () => {
        const previous = createMockBook('Book A');
        books.push(previous);
        selectFile('book.epub').succeed();
        await expectLoaded('Book A');
        messages.length = 0;

        const frame = document.getElementById('playerFrame');
        // Untrusted frames cannot drive reader controls.
        window.dispatchEvent(new MessageEvent('message', {
            data: 'CLOSE_KOKORO_PLAYER', source: window,
        }));
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
        expect(messages).toHaveLength(0);

        window.dispatchEvent(new MessageEvent('message', {
            data: 'CLOSE_KOKORO_PLAYER', source: frame.contentWindow,
            origin: window.location.origin,
        }));
        expect(frame.contentWindow.postMessage)
            .toHaveBeenCalledWith('PAUSE_KOKORO_PLAYER', window.location.origin);
        expect(document.getElementById('filePickerOverlay').style.display).toBe('flex');
        expect(document.getElementById('cancelDocumentPicker').hidden).toBe(false);
        expect(previous.destroy).not.toHaveBeenCalled();
        document.getElementById('cancelDocumentPicker').click();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
    });

    test('Close during chapter extraction prevents late autoplay; new document restores preference', async () => {
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'mediapipe', mediaPipeVariant: 'cpu',
            localVoice: 'af_heart', autoplayReader: true,
        });
        const previous = createMockBook('Book A');
        const pendingChapter = deferred();
        previous.sections[1].load.mockImplementationOnce(() => pendingChapter.promise);
        books.push(previous);
        selectFile('book.epub').succeed();
        await expectLoaded('Book A');

        document.getElementById('nextChapter').click();
        for (let i = 0; i < 30 && previous.sections[1].load.mock.calls.length === 0; i++) {
            await tick();
        }
        expect(previous.sections[1].load).toHaveBeenCalledTimes(1);

        const frame = document.getElementById('playerFrame');
        window.dispatchEvent(new MessageEvent('message', {
            data: 'CLOSE_KOKORO_PLAYER', source: frame.contentWindow,
            origin: window.location.origin,
        }));
        pendingChapter.resolve(documentWithText('Delayed chapter.'));
        for (let i = 0; i < 30 &&
            !browser.storage.local.set.mock.calls.some(([entry]) => entry.pendingTitle === 'Book A 2');
            i++) await tick();
        const lateWrite = browser.storage.local.set.mock.calls
            .map(([value]) => value).find(value => value.pendingTitle === 'Book A 2');
        expect(lateWrite.pendingAutoplay).toBe(false);
        expect(document.getElementById('filePickerOverlay').style.display).toBe('flex');
        expect(previous.destroy).not.toHaveBeenCalled();

        const bytes = new (require('util').TextEncoder)().encode('Replacement document.');
        selectFile('replacement.txt', 'text/plain').succeed(bytes.buffer);
        for (let i = 0; i < 30 &&
            !browser.storage.local.set.mock.calls.some(([entry]) => entry.pendingTitle === 'replacement.txt');
            i++) await tick();
        const nextWrite = browser.storage.local.set.mock.calls
            .map(([value]) => value).find(value => value.pendingTitle === 'replacement.txt');
        expect(nextWrite.pendingAutoplay).toBe(true);
        expect(messages).toContain('RESUME_READER_AUTOPLAY');
    });

    test('reader sentence shortcuts reach the iframe exactly once and only for this visible tab', async () => {
        const bookA = createMockBook('Book A');
        books.push(bookA);
        selectFile('book.epub').succeed();
        await expectLoaded('Book A');
        messages.length = 0;

        const listener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        expect(await listener({ action: 'KOKORO_READER_NAV', tabId: 66,
            direction: 'NAV_NEXT' })).toBe(false);
        expect(await listener({ action: 'KOKORO_READER_NAV', tabId: 55,
            direction: 'UNKNOWN' })).toBe(false);
        expect(messages).toHaveLength(0);
        expect(await listener({ action: 'KOKORO_READER_NAV', tabId: 55,
            direction: 'NAV_NEXT' })).toBe(true);
        expect(await listener({ action: 'KOKORO_READER_NAV', tabId: 55,
            direction: 'NAV_PREV' })).toBe(true);
        expect(messages).toEqual(['NAV_NEXT', 'NAV_PREV']);

        document.getElementById('openAnotherDocument').click();
        expect(await listener({ action: 'KOKORO_READER_NAV', tabId: 55,
            direction: 'NAV_NEXT' })).toBe(false);
        expect(messages).toEqual(['NAV_NEXT', 'NAV_PREV']);
    });

    test('opt-in continuous EPUB mode advances once from the acknowledged chapter and starts audio', async () => {
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'mediapipe', mediaPipeVariant: 'cpu',
            localVoice: 'af_heart', autoplayReader: false, continuousReader: true,
        });
        const source = createMockBook('Book A');
        books.push(source);
        selectFile('book.epub').succeed();
        await expectLoaded('Book A');
        const initial = browser.storage.local.set.mock.lastCall[0];
        expect(initial.pendingContinuousReader).toBe(true);
        expect(initial.pendingAutoplay).toBe(false);
        acknowledgeCurrentChapter();
        const frame = document.getElementById('playerFrame');
        const revision = initial.pendingReaderReloadRevision;

        // Ignore the wrong frame, origin, revision, and unacknowledged message.
        const ended = { type: 'KOKORO_READER_CHAPTER_ENDED', revision };
        for (const event of [
            { data: ended, source: window, origin: window.location.origin },
            { data: ended, source: frame.contentWindow, origin: 'https://invalid.example' },
            { data: { ...ended, revision: revision + 10 },
                source: frame.contentWindow, origin: window.location.origin },
        ]) {
            window.dispatchEvent(new MessageEvent('message', event));
        }
        expect(source.sections[1].load).not.toHaveBeenCalled();

        window.dispatchEvent(new MessageEvent('message', {
            data: ended, source: frame.contentWindow, origin: window.location.origin,
        }));
        window.dispatchEvent(new MessageEvent('message', {
            data: ended, source: frame.contentWindow, origin: window.location.origin,
        }));
        for (let i = 0; i < 30 && !browser.storage.local.set.mock.calls
            .some(([value]) => value.pendingTitle === 'Book A 2'); i++) await tick();
        expect(source.sections[1].load).toHaveBeenCalledTimes(1);
        const second = browser.storage.local.set.mock.calls
            .map(([value]) => value).find(value => value.pendingTitle === 'Book A 2');
        expect(second.pendingAutoplay).toBe(true);
        expect(second.pendingContinuousReader).toBe(true);
        expect(document.querySelector('.playable-chapter.active').dataset.href).toBe('next.xhtml');

        // There is no third chapter; return a terminal signal instead of
        // attempting to load another section or replay the final chapter.
        acknowledgeCurrentChapter();
        const written = browser.storage.local.set.mock.calls.length;
        const last = {
            type: 'KOKORO_READER_CHAPTER_ENDED',
            revision: second.pendingReaderReloadRevision,
        };
        window.dispatchEvent(new MessageEvent('message', {
            data: last, source: frame.contentWindow, origin: window.location.origin,
        }));
        expect(messages).toContainEqual({
            type: 'KOKORO_READER_LAST_CHAPTER', revision: last.revision,
        });
        expect(browser.storage.local.set).toHaveBeenCalledTimes(written);
    });

    describe('an EPUB chapter that cannot be loaded (#376)', () => {
        const last = () => browser.storage.local.set.mock.lastCall?.[0];
        const chapterError = () => document.getElementById('chapterError');

        /** The first of five chapters is open. `broken`: numbers of those that fail. */
        async function openDamagedBook(broken) {
            browser.storage.sync.get.mockResolvedValue({
                ttsBackend: 'mediapipe', autoplayReader: true, continuousReader: true,
            });
            jest.spyOn(console, 'error').mockImplementation(() => {});
            const hrefs = [1, 2, 3, 4, 5].map((n) => `c${n}.xhtml`);
            books.push(createBookFromSections(hrefs.map((href, index) => ({
                href, url: href, index,
                load: jest.fn(async () => {
                    if (broken.includes(index + 1)) throw new Error('File not found in the epub: ' + href);
                    return documentWithText(`Text ${index + 1}.`);
                }),
                unload: jest.fn(),
            })), hrefs.map((href, index) => ({ label: `Chapter ${index + 1}`, href }))));
            selectFile('damaged.epub').succeed();
            await published('Chapter 1');
        }

        async function published(title) {
            for (let i = 0; i < 40 && last()?.pendingTitle !== title; i++) await tick();
            expect(last().pendingTitle).toBe(title);
            acknowledgeCurrentChapter();
            return last();
        }

        function endChapter() {
            window.dispatchEvent(new MessageEvent('message', {
                data: { type: 'KOKORO_READER_CHAPTER_ENDED', revision: last().pendingReaderReloadRevision },
                source: document.getElementById('playerFrame').contentWindow, origin: window.location.origin,
            }));
        }

        beforeEach(() => { browser.storage.local.set.mockClear(); });
        afterEach(() => { console.error.mockRestore(); });

        test('is reported and passed in continuous reading', async () => {
            await openDamagedBook([2]);
            endChapter();
            expect(await published('Chapter 2')).toEqual(expect.objectContaining({
                pendingContent: [], pendingAutoplay: true, pendingContinuousReader: true,
            }));
            expect(messages).not.toContain('STOP_KOKORO_CHAPTER');
            endChapter(); // the player does this for a chapter without text
            expect((await published('Chapter 3')).pendingContent[0].content).toBe('Text 3.');
            expect(chapterError().hidden).toBe(false);
            expect(chapterError().textContent).toMatch(/"Chapter 2": File not found/);
            endChapter();
            await published('Chapter 4');
            expect(chapterError().hidden).toBe(true);
        });

        test('ends continuous reading after three in a row, until Play', async () => {
            await openDamagedBook([2, 3, 4]);
            for (const [title, readsOn] of [['Chapter 2', true], ['Chapter 3', true], ['Chapter 4', false]]) {
                endChapter();
                expect((await published(title)).pendingAutoplay).toBe(readsOn);
            }
            expect(chapterError().textContent).toMatch(/"Chapter 4"/);
            endChapter(); // Play
            expect(await published('Chapter 5')).toEqual(expect.objectContaining({ pendingAutoplay: true }));
        });

        test('stops the earlier chapter when it was chosen from the list', async () => {
            await openDamagedBook([2]);
            document.querySelectorAll('.playable-chapter')[1].click();
            expect(await published('Chapter 2')).toEqual(expect.objectContaining({
                pendingContent: [], pendingAutoplay: false,
            }));
            expect(messages).toContain('STOP_KOKORO_CHAPTER');
            expect(chapterError().hidden).toBe(false);
            document.querySelectorAll('.playable-chapter')[2].click();
            expect((await published('Chapter 3')).pendingAutoplay).toBe(true);
            expect(chapterError().hidden).toBe(true);
        });
    });

    test('continuous mode advances past repeated fragment IDs in different XHTML files', async () => {
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'mediapipe', autoplayReader: false, continuousReader: true,
        });
        const source = createMockBook('Repeated IDs');
        const names = ['a.xhtml', 'b.xhtml', 'c.xhtml'];
        source.sections[0].href = names[0];
        source.sections[0].url = names[0];
        source.sections[1].href = names[1];
        source.sections[1].url = names[1];
        source.sections.push({
            href: names[2], url: names[2], index: 2,
            load: jest.fn(async () => documentWithText('Third chapter text.')),
            unload: jest.fn(),
        });
        source.spine.length = 3;
        source.sections.forEach((section, i) => {
            section.load.mockResolvedValue(new DOMParser().parseFromString(
                '<body><h1 id="title">Chapter ' + (i + 1) + '.</h1>' +
                '<p>Content ' + (i + 1) + '.</p></body>', 'text/html'));
        });
        source.navigation.toc = names.map((name, i) => ({
            href: name + '#title', label: 'Chapter ' + (i + 1),
        }));
        books.push(source);
        selectFile('repeated.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();
        const first = browser.storage.local.set.mock.lastCall[0];
        expect(first.pendingTitle).toBe('Chapter 1');
        acknowledgeCurrentChapter();
        const frame = document.getElementById('playerFrame');

        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READER_CHAPTER_ENDED',
                revision: first.pendingReaderReloadRevision },
            source: frame.contentWindow, origin: window.location.origin,
        }));
        for (let i = 0; i < 30 && !browser.storage.local.set.mock.calls
            .some(([v]) => v.pendingTitle === 'Chapter 2'); i++) await tick();
        const second = browser.storage.local.set.mock.calls
            .map(([value]) => value).find(v => v.pendingTitle === 'Chapter 2');
        expect(second).toBeDefined();
        acknowledgeCurrentChapter();

        // Both files contain id="title". Progress in B must never
        // activate A's identically named fragment in the sidebar.
        emitReadingProgress(0, { revision: second.pendingReaderReloadRevision });
        expect(document.querySelector('.playable-chapter.active').dataset.href)
            .toBe('b.xhtml#title');

        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READER_CHAPTER_ENDED',
                revision: second.pendingReaderReloadRevision },
            source: frame.contentWindow, origin: window.location.origin,
        }));
        for (let i = 0; i < 30 && !browser.storage.local.set.mock.calls
            .some(([v]) => v.pendingTitle === 'Chapter 3'); i++) await tick();
        const third = browser.storage.local.set.mock.calls
            .map(([value]) => value).find(v => v.pendingTitle === 'Chapter 3');
        expect(third).toBeDefined();
        expect(second.pendingAutoplay).toBe(true);
        expect(third.pendingAutoplay).toBe(true);
        expect(source.sections[1].load).toHaveBeenCalledTimes(1);
        expect(source.sections[2].load).toHaveBeenCalledTimes(1);
        expect(document.querySelector('.playable-chapter.active').dataset.href)
            .toBe('c.xhtml#title');
        acknowledgeCurrentChapter();
        const count = browser.storage.local.set.mock.calls.length;
        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READER_CHAPTER_ENDED',
                revision: third.pendingReaderReloadRevision },
            source: frame.contentWindow, origin: window.location.origin,
        }));
        expect(browser.storage.local.set).toHaveBeenCalledTimes(count);
        expect(messages).toContainEqual({
            type: 'KOKORO_READER_LAST_CHAPTER',
            revision: third.pendingReaderReloadRevision,
        });
    });

    async function expectChapterTitle(title) {
        const lastTitle = () => browser.storage.local.set.mock.calls
            .map(([value]) => value.pendingTitle).filter(Boolean).at(-1);
        for (let i = 0; i < 30 && lastTitle() !== title; i++) await tick();
        expect(lastTitle()).toBe(title);
    }

    function endCurrentChapter() {
        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READER_CHAPTER_ENDED', revision: acknowledgeCurrentChapter() },
            source: document.getElementById('playerFrame').contentWindow,
            origin: window.location.origin,
        }));
    }

    /** Open an EPUB whose first file has this body, with continuous reading on. */
    async function openContinuousBook(toc, firstFileBody) {
        browser.storage.sync.get.mockResolvedValue(
            { ttsBackend: 'mediapipe', continuousReader: true });
        const source = createMockBook('Book');
        source.navigation.toc = toc;
        source.sections[0].load.mockImplementation(async () =>
            new DOMParser().parseFromString(`<body>${firstFileBody}</body>`, 'text/html'));
        books.push(source);
        selectFile('book.epub').succeed();
        await expectChapterTitle(toc[0].label);
    }

    test('chapter buttons skip adjacent aliases but keep every TOC entry selectable', async () => {
        const source = createMockBook('Aliases');
        source.navigation.toc = [
            { href: 'start.xhtml', label: 'Part', subitems: [
                { href: 'start.xhtml', label: 'First chapter' },
                { href: 'next.xhtml', label: 'Last chapter' },
                { href: 'next.xhtml', label: 'Last alias' },
            ] },
        ];
        books.push(source);
        selectFile('aliases.epub').succeed();
        await expectChapterTitle('Part');
        const entries = [...document.querySelectorAll('.playable-chapter')];
        expect(entries).toHaveLength(4);
        const prev = document.getElementById('prevChapter');
        const next = document.getElementById('nextChapter');
        entries[1].click();
        await expectChapterTitle('First chapter');
        expect([...document.querySelectorAll('[aria-current="true"]')]).toEqual([entries[1]]);
        expect(prev.disabled).toBe(true);
        next.click();
        await expectChapterTitle('Last chapter');
        expect(next.disabled).toBe(true);
        expect(prev.disabled).toBe(false);
        entries[3].click();
        await expectChapterTitle('Last alias');
        prev.click();
        await expectChapterTitle('First chapter');
        expect(prev.disabled).toBe(true);
        expect(next.disabled).toBe(false);
    });

    test('continuous reading follows TOC occurrences through aliases to the final revision', async () => {
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'mediapipe', continuousReader: true,
        });
        const source = createMockBook('Aliases');
        source.navigation.toc = [
            { href: 'start.xhtml', label: 'Part', subitems: [
                { href: 'start.xhtml', label: 'Part opening' },
            ] },
            { href: 'next.xhtml', label: 'Main chapter' },
            // A later deliberate reference must not restart at the first occurrence.
            { href: 'start.xhtml', label: 'Reprise' },
            { href: 'start.xhtml', label: 'Reprise alias' },
        ];
        books.push(source);
        selectFile('reprise.epub').succeed();
        await expectChapterTitle('Part');
        const end = (revision) => window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READER_CHAPTER_ENDED', revision },
            source: document.getElementById('playerFrame').contentWindow,
            origin: window.location.origin,
        }));
        end(acknowledgeCurrentChapter());
        await expectChapterTitle('Main chapter');
        end(acknowledgeCurrentChapter());
        await expectChapterTitle('Reprise');
        const last = acknowledgeCurrentChapter();
        end(last);
        end(last);
        expect(document.getElementById('nextChapter').disabled).toBe(true);
        expect(latestPlayerReloadRevision()).toBe(last);
        expect(messages.filter(m => m?.type === 'KOKORO_READER_LAST_CHAPTER'))
            .toEqual([{ type: 'KOKORO_READER_LAST_CHAPTER', revision: last }]);
    });

    test('adjacent TOC anchors in one XHTML file do not replay the following subsection', async () => {
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'mediapipe', autoplayReader: false, continuousReader: true,
        });
        const source = createMockBook('Sections');
        source.navigation.toc = [
            { href: 'start.xhtml', label: 'First section', subitems: [
                { href: 'start.xhtml', label: 'First section alias' },
            ] },
            { href: 'start.xhtml#second', label: 'Second subsection' },
            { href: 'next.xhtml', label: 'Next file' },
        ];
        source.sections[0].load.mockResolvedValue(new DOMParser().parseFromString(
            '<body><h1 id="first">First part.</h1><p>First body.</p>' +
            '<h2 id="second">Second part.</h2><p>Second body.</p></body>',
            'text/html',
        ));
        books.push(source);
        selectFile('sections.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) {
            await tick();
        }
        const first = browser.storage.local.set.mock.lastCall[0];
        expect(first.pendingTitle).toBe('First section');
        expect(first.pendingContent.map(b => b.content).join(' ')).toContain('First body.');
        expect(first.pendingContent.map(b => b.content).join(' ')).not.toContain('Second part.');
        acknowledgeCurrentChapter();

        const frame = document.getElementById('playerFrame');
        window.dispatchEvent(new MessageEvent('message', {
            data: {
                type: 'KOKORO_READER_CHAPTER_ENDED',
                revision: first.pendingReaderReloadRevision,
            },
            source: frame.contentWindow,
            origin: window.location.origin,
        }));
        for (let i = 0; i < 30 && !browser.storage.local.set.mock.calls
            .some(([value]) => value.pendingTitle === 'Second subsection'); i++) await tick();
        const second = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .find(value => value.pendingTitle === 'Second subsection');
        expect(second.pendingStartIndex).toBeGreaterThan(0);
        expect(second.pendingContent.map(b => b.content).join(' ')).toContain('Second body.');
        expect(second.pendingAutoplay).toBe(true);
    });

    test('continuous reading does not replay a file whose first heading has its own TOC anchor', async () => {
        await openContinuousBook([
            { href: 'start.xhtml', label: 'Part', subitems: [
                { href: 'start.xhtml#one', label: 'Chapter one' },
            ] },
            { href: 'next.xhtml', label: 'Chapter two' },
        ], '<h1 id="one">Chapter one.</h1><p>First body.</p>');
        endCurrentChapter();
        await expectChapterTitle('Chapter two');
        const titles = browser.storage.local.set.mock.calls
            .map(([value]) => value.pendingTitle).filter(Boolean);
        expect(titles).toEqual(['Part', 'Chapter two']);
    });

    test('continuous reading keeps a later return to an earlier anchor in the same file', async () => {
        await openContinuousBook([
            { href: 'start.xhtml#one', label: 'One' },
            { href: 'start.xhtml#two', label: 'Two' },
            { href: 'start.xhtml#one', label: 'One again' },
            { href: 'next.xhtml', label: 'Last' },
        ], '<h2 id="one">One.</h2><h2 id="two">Two.</h2>');
        for (const next of ['Two', 'One again', 'Last']) {
            endCurrentChapter();
            await expectChapterTitle(next);
        }
    });

    test('late progress from the previous chapter cannot change what a loading chapter plays', async () => {
        await openContinuousBook([
            { href: 'start.xhtml', label: 'First' },
            { href: 'start.xhtml#two', label: 'Second' },
            { href: 'start.xhtml#three', label: 'Third' },
            { href: 'next.xhtml', label: 'Last' },
        ], '<p>One.</p><h2 id="two">Two.</h2><h2 id="three">Three.</h2>');
        const entries = [...document.querySelectorAll('.playable-chapter')];
        entries[2].click();
        await expectChapterTitle('Third');
        const oldRevision = acknowledgeCurrentChapter();

        // Hold the settings read, so that "Second" is still loading.
        let release;
        browser.storage.sync.get.mockClear();
        browser.storage.sync.get.mockReturnValue(new Promise((resolve) => { release = resolve; }));
        entries[1].click();
        for (let i = 0; i < 30 && !browser.storage.sync.get.mock.calls.length; i++) await tick();
        expect(browser.storage.sync.get).toHaveBeenCalled();
        emitReadingProgress(2, { revision: oldRevision });
        release({ ttsBackend: 'mediapipe', continuousReader: true });
        await expectChapterTitle('Second');
        const published = browser.storage.local.set.mock.calls.map(([value]) => value)
            .filter((value) => value.pendingTitle).at(-1);
        expect(published.pendingContent.map((block) => block.content)).toEqual(['One.', 'Two.']);
        expect(entries[1].getAttribute('aria-current')).toBe('true');
    });

    // Progress and bookmarks go to a store that outlives the open document.
    function useLiveLocalStorage() {
        const store = {};
        browser.storage.local.set.mockImplementation(async (value) => { Object.assign(store, value); });
        browser.storage.local.get.mockImplementation(async () => ({ ...store }));
        return store;
    }

    function repriseBook() {
        const source = createMockBook('Reprise');
        source.navigation.toc = [
            { href: 'start.xhtml', label: 'Opening' },
            { href: 'next.xhtml', label: 'Middle' },
            { href: 'start.xhtml', label: 'Reprise' },
        ];
        source.sections[0].load.mockImplementation(async () => new DOMParser().parseFromString(
            '<body><p>First line.</p><p>Second line.</p></body>', 'text/html'));
        return source;
    }

    const selectedEntry = () => [...document.querySelectorAll('.playable-chapter')]
        .findIndex((entry) => entry.getAttribute('aria-current') === 'true');

    test('bookmarks on a chapter listed twice return to the entry they were made on', async () => {
        useLiveLocalStorage();
        books.push(repriseBook());
        selectFile('reprise.epub').succeed();
        await expectChapterTitle('Opening');
        const entries = [...document.querySelectorAll('.playable-chapter')];
        const bookmark = async (count) => {
            acknowledgeCurrentChapter();
            emitReadingProgress(1);
            document.getElementById('addBookmark').click();
            const items = () => document.querySelectorAll('#bookmarkList li');
            for (let i = 0; i < 30 && items().length !== count; i++) await tick();
            expect(items()).toHaveLength(count);
        };
        await bookmark(1);
        entries[2].click();
        await expectChapterTitle('Reprise');
        // The same position under the other entry is a separate bookmark.
        await bookmark(2);

        entries[1].click();
        await expectChapterTitle('Middle');
        const open = (label) => [...document.querySelectorAll('#bookmarkList button')]
            .find((button) => button.textContent.includes(label)).click();
        open('Reprise');
        await expectChapterTitle('Reprise');
        expect(selectedEntry()).toBe(2);
        expect(document.getElementById('nextChapter').disabled).toBe(true);
        open('Opening');
        await expectChapterTitle('Opening');
        expect(selectedEntry()).toBe(0);
        expect(document.getElementById('nextChapter').disabled).toBe(false);
    });

    test('a bookmark stays on the first of two same-file entries with one anchor', async () => {
        useLiveLocalStorage();
        await openContinuousBook([
            { href: 'start.xhtml#one', label: 'One' },
            { href: 'start.xhtml#two', label: 'Two' },
            { href: 'start.xhtml#one', label: 'One again' },
            { href: 'next.xhtml', label: 'Last' },
        ], '<h2 id="one">One.</h2><h2 id="two">Two.</h2>');
        acknowledgeCurrentChapter();
        emitReadingProgress(0);
        document.getElementById('addBookmark').click();
        const go = () => document.querySelector('#bookmarkList .bookmark-go');
        for (let i = 0; i < 30 && !go(); i++) await tick();
        document.querySelectorAll('.playable-chapter')[3].click();
        await expectChapterTitle('Last');
        go().click();
        await expectChapterTitle('One');
        expect(selectedEntry()).toBe(0);
        endCurrentChapter();
        await expectChapterTitle('Two');
    });

    test('Resume and bookmarks return to the sentence, also in a file with one block', async () => {
        const store = useLiveLocalStorage();
        const { buffer } = Uint8Array.from(Buffer.from('One is here. Two is here. Three is here.'));
        const isAt = async (sentence) => {
            for (let i = 0; i < 30 && store.pendingStartSentence !== sentence; i++) await tick();
            expect(store).toMatchObject({ pendingStartIndex: 0, pendingStartSentence: sentence });
        };
        selectFile('one.txt', 'text/plain').succeed(buffer);
        await expectChapterTitle('one.txt');
        acknowledgeCurrentChapter();
        emitReadingProgress(0, { sentenceIndex: 1 });
        document.getElementById('addBookmark').click();
        const go = () => document.querySelector('#bookmarkList .bookmark-go');
        for (let i = 0; i < 30 && !go(); i++) await tick();
        expect(go().textContent).toBe('one.txt · 1, sentence 2');
        emitReadingProgress(0, { sentenceIndex: 2 });
        const saved = () => Object.entries(store)
            .find(([key]) => key.startsWith('readerProgress:'))?.[1];
        for (let i = 0; i < 60 && !saved(); i++) await new Promise((r) => setTimeout(r, 20));
        expect(saved()).toMatchObject({ blockIndex: 0, sentenceIndex: 2 });

        selectFile('one.txt', 'text/plain').succeed(buffer);
        const banner = document.getElementById('resumeBanner');
        for (let i = 0; i < 30 && banner.hidden; i++) await tick();
        expect(document.getElementById('resumeBannerText').textContent)
            .toContain('(block 1, sentence 3)');
        await isAt(0);
        document.getElementById('resumeReading').click();
        await isAt(2);
        go().click();
        await isAt(1);
    });

    test('resume on a chapter listed twice returns to the entry that was playing', async () => {
        const store = useLiveLocalStorage();
        books.push(repriseBook(), repriseBook());
        selectFile('reprise.epub').succeed();
        await expectChapterTitle('Opening');
        document.querySelectorAll('.playable-chapter')[2].click();
        await expectChapterTitle('Reprise');
        acknowledgeCurrentChapter();
        emitReadingProgress(1);
        const saved = () => Object.keys(store).some((key) => key.startsWith('readerProgress:'));
        for (let i = 0; i < 60 && !saved(); i++) await new Promise((r) => setTimeout(r, 20));
        expect(saved()).toBe(true);

        selectFile('reprise.epub').succeed();
        const banner = document.getElementById('resumeBanner');
        for (let i = 0; i < 30 && banner.hidden; i++) await tick();
        expect(document.getElementById('resumeBannerText').textContent).toContain('"Reprise"');
        document.getElementById('resumeReading').click();
        for (let i = 0; i < 30 && store.pendingStartIndex !== 1; i++) await tick();
        expect(store.pendingTitle).toBe('Reprise');
        expect(selectedEntry()).toBe(2);
    });

    test('Close, Cancel and explicit Play re-enable continuous handoff without changing documents', async () => {
        const { source, frame, revision } = await openContinuousBookA();
        window.dispatchEvent(new MessageEvent('message', {
            data: 'CLOSE_KOKORO_PLAYER',
            source: frame.contentWindow, origin: window.location.origin,
        }));
        document.getElementById('cancelDocumentPicker').click();
        const ended = { type: 'KOKORO_READER_CHAPTER_ENDED', revision };
        window.dispatchEvent(new MessageEvent('message', {
            data: ended, source: frame.contentWindow, origin: window.location.origin,
        }));
        expect(source.sections[1].load).not.toHaveBeenCalled();

        // A different origin or revision must never undo Close.
        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READER_RESUMED', revision },
            source: frame.contentWindow, origin: 'https://unknown.invalid',
        }));
        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READER_RESUMED', revision: revision + 1 },
            source: frame.contentWindow, origin: window.location.origin,
        }));
        window.dispatchEvent(new MessageEvent('message', {
            data: ended, source: frame.contentWindow, origin: window.location.origin,
        }));
        expect(source.sections[1].load).not.toHaveBeenCalled();

        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READER_RESUMED', revision },
            source: frame.contentWindow, origin: window.location.origin,
        }));
        window.dispatchEvent(new MessageEvent('message', {
            data: ended, source: frame.contentWindow, origin: window.location.origin,
        }));
        for (let i = 0; i < 30 && source.sections[1].load.mock.calls.length === 0; i++) {
            await tick();
        }
        expect(source.sections[1].load).toHaveBeenCalledTimes(1);
    });

    test('chapter ending behind the open picker advances once after Cancel', async () => {
        const { source, frame, revision } = await openContinuousBookA();
        document.getElementById('openAnotherDocument').click();
        const ended = { type: 'KOKORO_READER_CHAPTER_ENDED', revision };
        window.dispatchEvent(new MessageEvent('message', {
            data: ended, source: frame.contentWindow, origin: window.location.origin,
        }));
        window.dispatchEvent(new MessageEvent('message', {
            data: ended, source: frame.contentWindow, origin: window.location.origin,
        }));
        expect(source.sections[1].load).not.toHaveBeenCalled();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('flex');

        document.getElementById('cancelDocumentPicker').click();
        for (let i = 0; i < 30 && source.sections[1].load.mock.calls.length === 0; i++) {
            await tick();
        }
        expect(source.sections[1].load).toHaveBeenCalledTimes(1);
        for (let i = 0; i < 30 && !browser.storage.local.set.mock.calls
            .some(([v]) => v.pendingTitle === 'Book A 2'); i++) await tick();
        const second = browser.storage.local.set.mock.calls
            .map(([v]) => v).find(v => v.pendingTitle === 'Book A 2');
        expect(second.pendingAutoplay).toBe(true);
    });

    test('a successful replacement discards the previous document completion', async () => {
        const { source, frame, revision } = await openContinuousBookA();
        document.getElementById('openAnotherDocument').click();
        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READER_CHAPTER_ENDED', revision },
            source: frame.contentWindow, origin: window.location.origin,
        }));
        const bytes = new (require('util').TextEncoder)().encode('Replacement text.');
        selectFile('replacement.txt', 'text/plain').succeed(bytes.buffer);
        await expectPlainDocument('replacement.txt', 'Replacement text.');
        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READER_CHAPTER_ENDED', revision },
            source: frame.contentWindow, origin: window.location.origin,
        }));
        expect(source.sections[1].load).not.toHaveBeenCalled();
    });

    test('continuous handoff ignores disabled setting and pending manual chapter changes', async () => {
        const source = createMockBook('Book A');
        books.push(source);
        selectFile('book.epub').succeed();
        await expectLoaded('Book A');
        acknowledgeCurrentChapter();
        const first = browser.storage.local.set.mock.lastCall[0];
        const frame = document.getElementById('playerFrame');
        const ended = {
            type: 'KOKORO_READER_CHAPTER_ENDED',
            revision: first.pendingReaderReloadRevision,
        };
        // Default (off) never advances even if a message is received.
        window.dispatchEvent(new MessageEvent('message', {
            data: ended, source: frame.contentWindow, origin: window.location.origin,
        }));
        expect(source.sections[1].load).not.toHaveBeenCalled();

        // Even with continuous enabled, an old completion cannot skip a
        // chapter that the user just selected manually.
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'mediapipe', autoplayReader: false, continuousReader: true,
        });
        document.getElementById('openAnotherDocument').click();
        const replacement = createMockBook('Book B');
        books.push(replacement);
        selectFile('next.epub').succeed();
        for (let i = 0; i < 30 && !browser.storage.local.set.mock.calls
            .some(([v]) => v.pendingTitle === 'Book B 1'); i++) await tick();
        acknowledgeCurrentChapter();
        const fresh = browser.storage.local.set.mock.lastCall[0];
        document.getElementById('nextChapter').click();
        window.dispatchEvent(new MessageEvent('message', {
            data: { ...ended, revision: fresh.pendingReaderReloadRevision },
            source: frame.contentWindow, origin: window.location.origin,
        }));
        for (let i = 0; i < 30 && !browser.storage.local.set.mock.calls
            .some(([v]) => v.pendingTitle === 'Book B 2'); i++) await tick();
        expect(replacement.sections[1].load).toHaveBeenCalledTimes(1);
    });

    test('reads TXT into one reader chapter with escaped markup and intact local backend settings', async () => {
        const { TextEncoder } = require('util');
        const bytes = new TextEncoder().encode('Hello <world> & friends.\n\nSecond paragraph.');
        selectFile('notes.txt', 'text/plain').succeed(bytes.buffer);
        const stored = await expectPlainDocument('notes.txt', 'Hello <world> & friends.');
        expect(ePub).not.toHaveBeenCalled();
        expect(stored.pendingContent).toHaveLength(2);
        expect(stored.pendingContent[0].html).toContain('&lt;world&gt;');
        expect(stored.pendingTtsBackend).toBe('mediapipe');
        expect(stored.pendingMediaPipeVariant).toBe('cpu');
    });

    test('reads Markdown headings and words without treating markup as active HTML', async () => {
        const { TextEncoder } = require('util');
        selectFile('README.md', 'text/markdown').succeed(
            new TextEncoder().encode('# Main heading\n\n**Bold** and [docs](https://example.org).').buffer);
        const stored = await expectPlainDocument('README.md', 'Main heading');
        expect(stored.pendingContent.map(entry => entry.type)).toEqual(['h1', 'text']);
        expect(stored.pendingContent[1].content).toBe('Bold and docs.');
        expect(stored.pendingContent[1].html).not.toContain('https://example.org');
    });

    test('reads HTML paragraphs without importing scripts, links, or external markup', async () => {
        const { TextEncoder } = require('util');
        const markup = '<h2>A chapter</h2><p>Hello <b>reader</b>.</p>' +
            '<script>fetch("https://example.org/secrets")</script>' +
            '<p onclick="bad()">Last &amp; final.</p>';
        selectFile('book.html', 'text/html').succeed(
            new TextEncoder().encode(markup).buffer);
        const stored = await expectPlainDocument('book.html', 'Hello reader.');
        expect(stored.pendingContent.map(entry => entry.type)).toEqual(['h2', 'text', 'text']);
        expect(JSON.stringify(stored.pendingContent)).not.toContain('https://example.org');
        expect(JSON.stringify(stored.pendingContent)).not.toContain('onclick');
    });

    test('supports UTF-16-BOM plain text and reports binary files without closing picker', async () => {
        selectFile('unicode.text', 'text/plain').succeed(
            Uint8Array.from([0xff, 0xfe, 72, 0, 105, 0]).buffer);
        await expectPlainDocument('unicode.text', 'Hi');

        selectFile('garbled.txt', 'text/plain').succeed(
            Uint8Array.from([65, 0, 66]).buffer);
        await tick();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
        // The user must explicitly reopen the picker to replace a document;
        // a failed replacement never silently erases the working chapter.
        expect(document.getElementById('errorMsg').style.display).toBe('block');
        expect(document.getElementById('errorMsg').textContent).toContain('binary');
        expect(browser.storage.local.set.mock.calls.map(([value]) => value.pendingTitle))
            .toEqual(['unicode.text']);
    });

    test('opens DOCX headings, paragraphs and table cells using the same speech player', async () => {
        const buffer = await createDocxBuffer(
            '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Office document</w:t></w:r></w:p>' +
            '<w:p><w:r><w:t>Safe &amp; readable text.</w:t></w:r></w:p>' +
            '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Table cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>');
        selectFile('report.docx',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document').succeed(buffer);
        const pending = await expectPlainDocument('report.docx', 'Safe & readable text.');
        expect(pending.pendingContent.map(block => block.type))
            .toEqual(['h1', 'text', 'text']);
        expect(pending.pendingContent.map(block => block.content))
            .toEqual(['Office document', 'Safe & readable text.', 'Table cell']);
        expect(pending.pendingContent[1].html).toBe('Safe &amp; readable text.');
        expect(pending.pendingTtsBackend).toBe('mediapipe');
        expect(ePub).not.toHaveBeenCalled();
    });

    test('corrupt DOCX keeps picker open and preserves the previously playable book', async () => {
        const previous = createMockBook('Book A');
        books.push(previous);
        selectFile('book.epub').succeed();
        await expectLoaded('Book A');
        const previousWriteCount = browser.storage.local.set.mock.calls.length;

        document.getElementById('openAnotherDocument').click();
        selectFile('broken.docx').succeed(new Uint8Array([1, 2, 3]).buffer);
        for (let i = 0; i < 30 &&
            document.getElementById('errorMsg').style.display !== 'block'; i++) await tick();

        expect(document.getElementById('filePickerOverlay').style.display).toBe('flex');
        expect(document.getElementById('errorMsg').textContent).toContain('Unable to open DOCX');
        expect(document.querySelector('.chapter-label').textContent).toBe('Book A 1');
        expect(previous.destroy).not.toHaveBeenCalled();
        expect(browser.storage.local.set).toHaveBeenCalledTimes(previousWriteCount);
        document.getElementById('cancelDocumentPicker').click();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
    });

    test('DOCX stays uncommitted until async ZIP parsing finishes and Cancel can invalidate it', async () => {
        const previous = createMockBook('Book A');
        books.push(previous);
        selectFile('book.epub').succeed();
        await expectLoaded('Book A');
        const previousWrites = browser.storage.local.set.mock.calls.length;

        const waiting = deferred();
        const JSZip = require('jszip');
        global.JSZip = { loadAsync: jest.fn(() => waiting.promise) };
        document.getElementById('openAnotherDocument').click();
        selectFile('slow.docx').succeed(await createDocxBuffer());
        for (let i = 0; i < 30 && !global.JSZip.loadAsync.mock.calls.length; i++) await tick();

        expect(document.getElementById('filePickerOverlay').style.display).toBe('flex');
        document.getElementById('cancelDocumentPicker').click();
        const parsedZip = await JSZip.loadAsync(await createDocxBuffer());
        waiting.resolve(parsedZip);
        await tick();
        await tick();

        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
        expect(document.querySelector('.chapter-label').textContent).toBe('Book A 1');
        expect(browser.storage.local.set).toHaveBeenCalledTimes(previousWrites);
        expect(previous.destroy).not.toHaveBeenCalled();
    });

    test('switching EPUB to DOCX keeps archive until the iframe acknowledges the new chapter', async () => {
        const previous = createMockBook('Book A');
        books.push(previous);
        selectFile('old.epub').succeed();
        await expectLoaded('Book A');
        messages.length = 0;

        selectFile('new.docx').succeed(await createDocxBuffer());
        await expectPlainDocument('new.docx', 'Read this DOCX.');
        expect(previous.destroy).not.toHaveBeenCalled();
        acknowledgeCurrentChapter();
        for (let i = 0; i < 30 && previous.destroy.mock.calls.length === 0; i++) await tick();
        expect(previous.destroy).toHaveBeenCalledTimes(1);
    });

    test('rejects unknown document extensions before reading bytes', async () => {
        selectFile('notes.rtf', 'application/rtf');
        await tick();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('block');
        expect(document.getElementById('errorMsg').textContent).toContain('Unsupported format');
        expect(document.getElementById('errorMsg').style.display).toBe('block');
        expect(ePub).not.toHaveBeenCalled();
        expect(readers).toHaveLength(0);
    });

    test('stale text-file reads are aborted and cannot supersede a newer EPUB', async () => {
        const bookA = createMockBook('Book B');
        books.push(bookA);
        const oldReader = selectFile('older.md', 'text/markdown');
        const currentReader = selectFile('newer.epub', 'application/epub+zip');
        expect(oldReader.readyState).toBe(2);
        currentReader.succeed();
        await expectLoaded('Book B');
        expect(browser.storage.local.set.mock.calls.map(([value]) => value.pendingTitle))
            .toEqual(['Book B 1']);
        expect(document.getElementById('file-name-display').textContent).toBe('newer.epub');
    });

    test('switching from EPUB to TXT retains old archive until player acknowledges new text', async () => {
        const bookA = createMockBook('Book A');
        books.push(bookA);
        selectFile('old.epub').succeed();
        await expectLoaded('Book A');
        messages.length = 0;

        const { TextEncoder } = require('util');
        selectFile('new.txt', 'text/plain').succeed(
            new TextEncoder().encode('Fresh new document.').buffer);
        await expectPlainDocument('new.txt', 'Fresh new document.');
        expect(bookA.destroy).not.toHaveBeenCalled();
        acknowledgeCurrentChapter();
        for (let i = 0; i < 30 && bookA.destroy.mock.calls.length === 0; i++) await tick();
        expect(bookA.destroy).toHaveBeenCalledTimes(1);
        expect(ePub).toHaveBeenCalledTimes(1);
    });

    test('Open another and Cancel preserve active book, chapter and player', async () => {
        books.push(createMockBook('Book A'));
        selectFile('book-a.epub').succeed();
        await expectLoaded('Book A');
        const written = browser.storage.local.set.mock.calls.length;
        const sent = messages.length;

        document.getElementById('openAnotherDocument').click();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('flex');
        expect(document.getElementById('cancelDocumentPicker').hidden).toBe(false);
        expect(document.getElementById('file-name-display').textContent).toBe('No file selected.');
        document.getElementById('cancelDocumentPicker').click();

        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
        expect(document.querySelector('.chapter-label').textContent).toBe('Book A 1');
        expect(browser.storage.local.set).toHaveBeenCalledTimes(written);
        expect(messages).toHaveLength(sent);
    });

    test('cancel while a replacement file is reading aborts it and keeps the active document', async () => {
        books.push(createMockBook('Book A'));
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');
        document.getElementById('openAnotherDocument').click();
        const pending = selectFile('replacement.epub');
        expect(pending.readyState).toBe(FileReader.LOADING);
        document.getElementById('cancelDocumentPicker').click();
        expect(pending.readyState).toBe(2);
        await tick();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
        expect(document.querySelector('.chapter-label').textContent).toBe('Book A 1');
        expect(document.getElementById('errorMsg').style.display).toBe('none');
        expect(ePub).toHaveBeenCalledTimes(1);
    });

    test('cancel during EPUB open leaves active book unchanged and destroys old candidate', async () => {
        const candidateOpened = deferred();
        const existing = createMockBook('Book A');
        const candidate = createMockBook('Cancelled');
        candidate.open.mockImplementationOnce(() => candidateOpened.promise);
        books.push(existing, candidate);
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');
        document.getElementById('openAnotherDocument').click();
        selectFile('replacement.epub').succeed();
        for (let i = 0; i < 30 && candidate.open.mock.calls.length === 0; i++) await tick();
        expect(candidate.open).toHaveBeenCalledTimes(1);
        document.getElementById('cancelDocumentPicker').click();
        candidateOpened.resolve();
        await tick();
        await tick();
        expect(candidate.destroy).toHaveBeenCalledTimes(1);
        expect(existing.destroy).not.toHaveBeenCalled();
        expect(document.querySelector('.chapter-label').textContent).toBe('Book A 1');
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
    });

    test('a committed text replacement closes Cancel even while player storage is pending', async () => {
        const existing = createMockBook('Book A');
        books.push(existing);
        selectFile('old.epub').succeed();
        await expectLoaded('Book A');

        const stalledWrite = deferred();
        browser.storage.local.set.mockImplementationOnce(() => stalledWrite.promise);
        document.getElementById('openAnotherDocument').click();
        const bytes = new (require('util').TextEncoder)().encode('The next document is ready.');
        selectFile('new.txt', 'text/plain').succeed(bytes.buffer);
        for (let i = 0; i < 30 &&
            document.getElementById('filePickerOverlay').style.display !== 'none'; i++) await tick();

        // The file has committed; the old archive remains until iframe ACK.
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
        expect(document.querySelector('.chapter-label').textContent).toBe('new.txt');
        expect(existing.destroy).not.toHaveBeenCalled();
        document.getElementById('cancelDocumentPicker').click();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        expect(document.querySelector('.chapter-label').textContent).toBe('new.txt');

        stalledWrite.resolve();
        for (let i = 0; i < 30 &&
            !browser.storage.local.set.mock.calls.some(([value]) => value.pendingTitle === 'new.txt');
            i++) await tick();
        await tick();
        expect(browser.storage.local.set.mock.lastCall[0].pendingTitle).toBe('new.txt');
        expect(messages.at(-1)).toBe('KOKORO_READER_RELOAD');
    });

    test('a storage failure does not stop the chapter from reaching the player', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        browser.storage.local.set.mockRejectedValueOnce(new Error('Storage quota exceeded'));
        const bytes = new (require('util').TextEncoder)().encode('Readable text.');
        selectFile('text.txt', 'text/plain').succeed(bytes.buffer);
        for (let i = 0; i < 30 && messages.length === 0; i++) await tick();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
        expect(document.getElementById('chapterError').hidden).toBe(true);
        const [message] = document.getElementById('playerFrame')
            .contentWindow.postMessage.mock.calls.at(-1);
        expect(message.snapshot.pendingContent[0].content).toBe('Readable text.');
        expect(warn).toHaveBeenCalledWith(expect.any(String),
            expect.objectContaining({ message: 'Storage quota exceeded' }));
        warn.mockRestore();
    });

    test('publisher TOC stays authoritative until heading scan is explicitly selected', async () => {
        const publisher = createMockBook('Publisher');
        const heading = createMockBook('Publisher');
        const headingDoc = (title) => new DOMParser().parseFromString(
            '<html><body><h1 id="heading">' + title + '</h1><p>Body text.</p></body></html>',
            'text/html');
        publisher.sections[0].load.mockImplementation(async () => headingDoc('Scanned Title A'));
        // A line break in a heading still separates the words of its label.
        heading.sections[0].load.mockImplementation(async () => headingDoc('Scanned<br>Title A'));
        heading.sections[1].load.mockImplementation(async () => headingDoc('Scanned Title B'));
        books.push(publisher, heading);
        selectFile('default.epub').succeed();
        await expectLoaded('Publisher');
        expect(Array.from(document.querySelectorAll('.chapter-label'), node => node.textContent))
            .toEqual(['Publisher 1', 'Publisher 2']);
        expect(publisher.sections[0].load).toHaveBeenCalledTimes(1);
        expect(publisher.sections[1].load).not.toHaveBeenCalled();

        document.getElementById('openAnotherDocument').click();
        document.getElementById('scanDocumentHeadings').checked = true;
        selectFile('scanned.epub').succeed();
        for (let i = 0; i < 30 &&
            document.querySelector('.chapter-label')?.textContent !== 'Scanned Title A'; i++) await tick();
        expect(Array.from(document.querySelectorAll('.chapter-label'), node => node.textContent))
            .toEqual(['Scanned Title A', 'Scanned Title B']);
        expect(heading.sections[1].load).toHaveBeenCalledTimes(1);
    });

    test('publisher navigation hrefs resolve relative to nav.xhtml while preserving order and fragments', async () => {
        const candidate = createMockBook('Publisher');
        candidate.packaging = { navPath: 'Nav/nav.xhtml' };
        candidate.sections[0].href = 'Text/ch1.xhtml';
        candidate.sections[0].url = 'Text/ch1.xhtml';
        candidate.sections[1].href = 'Text/ch2.xhtml';
        candidate.sections[1].url = 'Text/ch2.xhtml';
        candidate.sections[0].load.mockResolvedValue(
            new DOMParser().parseFromString('<p id="intro">First chapter text.</p>', 'text/html'));
        candidate.navigation.toc = [
            { href: '../Text/ch1.xhtml#intro', label: 'Chapter One' },
            { href: '../Text/ch2.xhtml', label: 'Chapter Two' },
        ];
        books.push(candidate);
        selectFile('nested-nav.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();

        expect(Array.from(document.querySelectorAll('.playable-chapter'), el => el.dataset.href))
            .toEqual(['Text/ch1.xhtml#intro', 'Text/ch2.xhtml']);
        expect(browser.storage.local.set.mock.lastCall[0].pendingTitle).toBe('Chapter One');
        expect(browser.storage.local.set.mock.lastCall[0].pendingContent.map(b => b.content))
            .toContain('First chapter text.');
        expect(candidate.sections[0].load).toHaveBeenCalledTimes(1);
        expect(candidate.sections[1].load).not.toHaveBeenCalled();
        expect(document.getElementById('chapterError').hidden).toBe(true);

        document.getElementById('nextChapter').click();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length < 2; i++) await tick();
        expect(browser.storage.local.set.mock.lastCall[0].pendingTitle).toBe('Chapter Two');
    });

    test('navigation-relative link wins when an identical root-level filename also exists', async () => {
        const candidate = createMockBook('Publisher');
        candidate.packaging = { navPath: 'Nav/nav.xhtml' };
        candidate.sections[0].href = 'chapter.xhtml';
        candidate.sections[0].url = 'chapter.xhtml';
        candidate.sections[1].href = 'Nav/chapter.xhtml';
        candidate.sections[1].url = 'Nav/chapter.xhtml';
        candidate.sections[0].load.mockResolvedValue(documentWithText('Wrong root-level chapter.'));
        candidate.sections[1].load.mockResolvedValue(documentWithText('Correct navigation chapter.'));
        candidate.navigation.toc = [{ href: 'chapter.xhtml', label: 'Navigation chapter' }];
        books.push(candidate);
        selectFile('colliding-names.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();

        expect(document.querySelector('.playable-chapter').dataset.href)
            .toBe('Nav/chapter.xhtml');
        expect(candidate.sections[0].load).not.toHaveBeenCalled();
        expect(candidate.sections[1].load).toHaveBeenCalledTimes(1);
        expect(browser.storage.local.set.mock.lastCall[0].pendingContent[0].content)
            .toContain('Correct navigation chapter.');
    });

    test('fragment-only TOC link plays the navigation document when it belongs to the spine', async () => {
        const candidate = createMockBook('Publisher');
        candidate.packaging = { navPath: 'Nav/nav.xhtml' };
        candidate.sections[0].href = 'Nav/nav.xhtml';
        candidate.sections[0].url = 'Nav/nav.xhtml';
        candidate.sections[0].load.mockResolvedValue(
            new DOMParser().parseFromString(
                '<body><h1 id="chapter1">Chapter in navigation document</h1></body>',
                'text/html'));
        candidate.navigation.toc = [{ href: '#chapter1', label: 'Navigation chapter' }];
        books.push(candidate);
        selectFile('fragment-nav.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();

        expect(document.querySelector('.playable-chapter').dataset.href)
            .toBe('Nav/nav.xhtml#chapter1');
        const navStored = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .find(value => value.pendingTitle === 'Navigation chapter');
        expect(navStored.pendingStartIndex).toBe(0);
        expect(document.getElementById('chapterError').hidden).toBe(true);
    });

    test('heading-scanned paths are not redirected by a same-name navigation-relative chapter', async () => {
        const candidate = createMockBook('Publisher');
        candidate.packaging = { navPath: 'Nav/nav.xhtml' };
        candidate.sections[0].href = 'chapter.xhtml';
        candidate.sections[0].url = 'chapter.xhtml';
        candidate.sections[1].href = 'Nav/chapter.xhtml';
        candidate.sections[1].url = 'Nav/chapter.xhtml';
        candidate.sections[0].load.mockResolvedValue(new DOMParser().parseFromString(
            '<body><h1 id="root">The root chapter.</h1></body>', 'text/html'));
        candidate.sections[1].load.mockResolvedValue(new DOMParser().parseFromString(
            '<body><h1 id="nav">The navigation chapter.</h1></body>', 'text/html'));
        candidate.navigation.toc = [{ href: 'chapter.xhtml', label: 'Publisher item' }];
        document.getElementById('scanDocumentHeadings').checked = true;
        books.push(candidate);
        selectFile('scan-collision.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();

        expect(Array.from(document.querySelectorAll('.playable-chapter'), el => el.dataset.href))
            .toEqual(['chapter.xhtml#root', 'Nav/chapter.xhtml#nav']);
        const rootStored = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .find(value => value.pendingTitle === 'The root chapter.');
        expect(rootStored.pendingContent[0].content).toBe('The root chapter.');
        expect(document.getElementById('chapterError').hidden).toBe(true);
    });

    test('heading scan without discovered headings still resolves publisher navigation-relative paths', async () => {
        const candidate = createMockBook('Publisher');
        candidate.packaging = { navPath: 'Nav/nav.xhtml' };
        candidate.sections[0].href = 'Text/ch1.xhtml';
        candidate.sections[0].url = 'Text/ch1.xhtml';
        candidate.sections[1].href = 'Text/ch2.xhtml';
        candidate.sections[1].url = 'Text/ch2.xhtml';
        candidate.navigation.toc = [
            { href: '../Text/ch1.xhtml', label: 'Original chapter one' },
            { href: '../Text/ch2.xhtml', label: 'Original chapter two' },
        ];
        document.getElementById('scanDocumentHeadings').checked = true;
        books.push(candidate);
        selectFile('no-headings.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();

        expect(Array.from(document.querySelectorAll('.playable-chapter'), el => el.dataset.href))
            .toEqual(['Text/ch1.xhtml', 'Text/ch2.xhtml']);
        expect(browser.storage.local.set.mock.lastCall[0].pendingTitle)
            .toBe('Original chapter one');
        expect(candidate.sections[1].load).toHaveBeenCalledTimes(1); // heading scan only
        expect(candidate.sections[0].load).toHaveBeenCalledTimes(2); // scan + speech
    });

    test('chapter selection uses focusable native buttons and announces active state', async () => {
        const candidate = createMockBook('Accessible');
        books.push(candidate);
        selectFile('accessible.epub').succeed();
        await expectLoaded('Accessible');

        const chapters = [...document.querySelectorAll('.playable-chapter')];
        expect(chapters).toHaveLength(2);
        for (const chapter of chapters) {
            expect(chapter.tagName).toBe('BUTTON');
            expect(chapter.type).toBe('button');
            expect(chapter.tabIndex).toBe(0);
            expect(chapter.closest('.chapter-item')).not.toBeNull();
            expect(chapter.querySelector('button')).toBeNull();
        }
        chapters[0].focus();
        expect(document.activeElement).toBe(chapters[0]);
        expect(chapters[0].getAttribute('aria-current')).toBe('true');
        expect(chapters[1].hasAttribute('aria-current')).toBe(false);

        chapters[1].click();
        for (let i = 0; i < 30 && !browser.storage.local.set.mock.calls
            .some(([entry]) => entry.pendingTitle === 'Accessible 2'); i++) await tick();
        expect(chapters[0].hasAttribute('aria-current')).toBe(false);
        expect(chapters[1].getAttribute('aria-current')).toBe('true');
        expect(document.querySelectorAll('.playable-chapter[aria-current="true"]'))
            .toHaveLength(1);
        expect(document.getElementById('prevChapter').disabled).toBe(false);
        expect(document.getElementById('nextChapter').disabled).toBe(true);
    });

    test('TOC group expansion uses independent focusable buttons with accurate ARIA', async () => {
        const candidate = createMockBook('Grouped');
        candidate.navigation.toc = [
            { href: '', label: 'Part A', subitems: [
                { href: 'start.xhtml', label: 'Chapter 1' },
                { href: 'next.xhtml', label: 'Chapter 2' },
            ] },
        ];
        books.push(candidate);
        selectFile('groups.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) {
            await tick();
        }

        const group = document.querySelector('.chapter-group');
        const toggle = group.querySelector('.chapter-toggle');
        expect(toggle.tagName).toBe('BUTTON');
        expect(toggle.type).toBe('button');
        expect(toggle.tabIndex).toBe(0);
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('Collapse Part A');
        const controlled = document.getElementById(toggle.getAttribute('aria-controls'));
        expect(controlled).toBe(group.querySelector('.sub-items'));
        expect(group.querySelector('.playable-chapter')).not.toBeNull();
        expect(toggle.querySelector('button')).toBeNull();

        toggle.focus();
        expect(document.activeElement).toBe(toggle);
        toggle.click();
        expect(group.classList.contains('expanded')).toBe(false);
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(toggle.getAttribute('aria-label')).toBe('Expand Part A');
        toggle.click();
        expect(group.classList.contains('expanded')).toBe(true);
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect(document.querySelector('.playable-chapter.active').dataset.href)
            .toBe('start.xhtml');
        expect(browser.storage.local.set.mock.calls.filter(([v]) =>
            v.pendingTitle === 'Chapter 1')).toHaveLength(1);
    });

    test('hiding and restoring the sidebar transfers keyboard focus to a visible control', async () => {
        const source = createMockBook('Navigation');
        books.push(source);
        selectFile('navigation.epub').succeed();
        await expectLoaded('Navigation');

        const hide = document.getElementById('toggleSidebar');
        const show = document.getElementById('showSidebarBtn');
        hide.focus();
        expect(document.activeElement).toBe(hide);
        hide.click();
        expect(document.querySelector('.app-container').classList.contains('sidebar-hidden'))
            .toBe(true);
        expect(show.style.display).toBe('block');
        expect(document.activeElement).toBe(show);

        show.click();
        expect(document.querySelector('.app-container').classList.contains('sidebar-hidden'))
            .toBe(false);
        expect(show.style.display).toBe('none');
        expect(document.activeElement).toBe(hide);
    });

    test('the custom Browse control retains a keyboard-accessible native input', () => {
        const fs = require('fs');
        const path = require('path');
        const source = fs.readFileSync(path.join(__dirname, '..', 'reader.css'), 'utf8');
        const inputRule = source.match(/#fileInput\s*\{([^}]+)\}/);
        expect(inputRule).not.toBeNull();
        expect(inputRule[1]).not.toMatch(/display\s*:\s*none/);
        expect(source).toMatch(/\.file-input-wrapper:focus-within\s+\.custom-file-label/);
    });

    test('reader controls and file-loading status expose accessible labels and announcements', () => {
        const fs = require('fs');
        const path = require('path');
        const html = fs.readFileSync(path.join(__dirname, '..', 'reader.html'), 'utf8');
        const source = new DOMParser().parseFromString(html, 'text/html');
        expect(source.getElementById('toggleSidebar').getAttribute('aria-label'))
            .toBe('Hide chapter sidebar');
        expect(source.getElementById('showSidebarBtn').getAttribute('aria-label'))
            .toBe('Show chapter sidebar');
        expect(source.getElementById('chapterList').getAttribute('role'))
            .toBe('navigation');
        expect(source.getElementById('chapterList').getAttribute('aria-label'))
            .toBe('Chapters');
        expect(source.getElementById('errorMsg').getAttribute('role')).toBe('alert');
        expect(source.getElementById('loadingStatus').getAttribute('role')).toBe('status');
        expect(source.getElementById('loadingStatus').getAttribute('aria-live'))
            .toBe('polite');
        expect(source.getElementById('chapterError').getAttribute('role'))
            .toBe('alert');
        expect(source.querySelector('label[for="fileInput"]')).not.toBeNull();
    });

    test('active chapter styling includes non-color cues beyond accent fill (#17)', () => {
        const fs = require('fs');
        const path = require('path');
        const css = fs.readFileSync(path.join(__dirname, '..', 'reader.css'), 'utf8');
        expect(css).toMatch(/\.chapter-item\.active\s*\{[^}]*font-weight\s*:\s*700/s);
        expect(css).toMatch(/\.chapter-item\.active\s*\{[^}]*border-left-color/s);
        expect(css).toMatch(/\.dark-theme\s+\.chapter-item\.active\s*\{[^}]*border-left-color/s);
    });

    test('picker drag-active highlights the full overlay, not only the drop card (#17)', () => {
        const fs = require('fs');
        const path = require('path');
        const css = fs.readFileSync(path.join(__dirname, '..', 'reader.css'), 'utf8');
        const js = fs.readFileSync(path.join(__dirname, '..', 'reader.js'), 'utf8');
        const overlayDragRule = css.match(/#filePickerOverlay\.drag-active\s*\{([^}]+)\}/);
        expect(overlayDragRule).not.toBeNull();
        expect(overlayDragRule[1]).toMatch(/background-color\s*:\s*var\(--hover-color\)/);
        expect(css).toMatch(/#filePickerOverlay\.drag-active\s+\.picker-content/);
        expect(js).toMatch(/filePickerOverlay\.addEventListener\('dragenter'/);
        expect(js).toMatch(/setPickerDragActive/);
        expect(js).toMatch(/clearPickerDragState/);
        expect(js).toMatch(/pickerDragDepth/);

        const overlay = document.getElementById('filePickerOverlay');
        const zone = document.getElementById('dropZone');
        // Nest dropZone under overlay so child boundary events match production HTML.
        overlay.appendChild(zone);
        expect(overlay.classList.contains('drag-active')).toBe(false);

        overlay.dispatchEvent(new Event('dragenter', { bubbles: true }));
        expect(overlay.classList.contains('drag-active')).toBe(true);
        expect(zone.classList.contains('drag-active')).toBe(true);

        // Crossing into a child: leave bubbles from overlay path then enter on child.
        // Depth counting must keep the overlay cue until the drag fully leaves.
        zone.dispatchEvent(new Event('dragleave', { bubbles: true }));
        zone.dispatchEvent(new Event('dragenter', { bubbles: true }));
        expect(overlay.classList.contains('drag-active')).toBe(true);
        expect(zone.classList.contains('drag-active')).toBe(true);

        overlay.dispatchEvent(new Event('dragleave', { bubbles: true }));
        overlay.dispatchEvent(new Event('dragleave', { bubbles: true }));
        expect(overlay.classList.contains('drag-active')).toBe(false);
        expect(zone.classList.contains('drag-active')).toBe(false);
    });

    test('closing the picker clears a mid-drag cue so reopen is not stale (#17)', async () => {
        const overlay = document.getElementById('filePickerOverlay');
        const zone = document.getElementById('dropZone');
        books.push(createMockBook('DragClear'));
        selectFile('drag-clear.epub').succeed();
        await expectLoaded('DragClear');

        document.getElementById('openAnotherDocument').click();
        expect(overlay.style.display).not.toBe('none');

        overlay.dispatchEvent(new Event('dragenter', { bubbles: true }));
        expect(overlay.classList.contains('drag-active')).toBe(true);
        expect(zone.classList.contains('drag-active')).toBe(true);

        document.getElementById('cancelDocumentPicker').click();
        expect(overlay.style.display).toBe('none');
        expect(overlay.classList.contains('drag-active')).toBe(false);
        expect(zone.classList.contains('drag-active')).toBe(false);

        document.getElementById('openAnotherDocument').click();
        expect(overlay.style.display).not.toBe('none');
        expect(overlay.classList.contains('drag-active')).toBe(false);
        expect(zone.classList.contains('drag-active')).toBe(false);
    });

    test('acceptance-style two-chapter publisher TOC enables Next only after first chapter activates', async () => {
        // Mirrors the live Chromium EPUB fixture: two spine files, publisher
        // nav labels First/Second Chapter, no heading scan.
        const candidate = createMockBook('Acceptance');
        candidate.packaging = { navPath: 'nav.xhtml' };
        candidate.sections[0].href = 'first.xhtml';
        candidate.sections[0].url = 'first.xhtml';
        candidate.sections[1].href = 'second.xhtml';
        candidate.sections[1].url = 'second.xhtml';
        candidate.sections[0].load.mockResolvedValue(
            new DOMParser().parseFromString(
                '<body><p id="first">Hello first chapter.</p></body>', 'text/html'));
        candidate.sections[1].load.mockResolvedValue(
            new DOMParser().parseFromString(
                '<body><p id="second">Hello second chapter.</p></body>', 'text/html'));
        candidate.navigation.toc = [
            { href: 'first.xhtml', label: 'First Chapter' },
            { href: 'second.xhtml', label: 'Second Chapter' },
        ];
        books.push(candidate);
        selectFile('offline-reader-acceptance.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) {
            await tick();
        }

        expect(document.querySelectorAll('.playable-chapter')).toHaveLength(2);
        expect(Array.from(document.querySelectorAll('.playable-chapter'),
            el => el.dataset.href)).toEqual(['first.xhtml', 'second.xhtml']);
        expect(document.querySelector('.playable-chapter.active .chapter-label').textContent)
            .toBe('First Chapter');
        expect(document.getElementById('prevChapter').disabled).toBe(true);
        expect(document.getElementById('nextChapter').disabled).toBe(false);
        expect(document.getElementById('prevChapter').getAttribute('aria-disabled'))
            .toBe('true');
        expect(document.getElementById('nextChapter').getAttribute('aria-disabled'))
            .toBe('false');
        expect(browser.storage.local.set.mock.lastCall[0].pendingTitle).toBe('First Chapter');
        expect(browser.storage.local.set.mock.lastCall[0].pendingContent).toEqual([
            expect.objectContaining({ content: 'Hello first chapter.' }),
        ]);

        document.getElementById('nextChapter').click();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length < 2; i++) {
            await tick();
        }
        expect(browser.storage.local.set.mock.lastCall[0].pendingTitle).toBe('Second Chapter');
        expect(browser.storage.local.set.mock.lastCall[0].pendingContent).toEqual([
            expect.objectContaining({ content: 'Hello second chapter.' }),
        ]);
        expect(document.querySelector('.playable-chapter.active .chapter-label').textContent)
            .toBe('Second Chapter');
        expect(document.getElementById('prevChapter').disabled).toBe(false);
        expect(document.getElementById('nextChapter').disabled).toBe(true);
    });

    test('non-linked publisher TOC groups are preserved but skipped by playback and Prev/Next', async () => {
        const candidate = createMockBook('Publisher');
        candidate.navigation.toc = [
            { href: '', label: 'Part One', subitems: [
                { href: 'start.xhtml', label: 'First linked chapter' },
                { href: 'next.xhtml', label: 'Second linked chapter' },
            ] },
            { href: '', label: 'Acknowledgments group', subitems: [] },
        ];
        books.push(candidate);
        selectFile('grouped.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();

        expect(Array.from(document.querySelectorAll('.chapter-label'), el => el.textContent))
            .toEqual(['Part One', 'First linked chapter', 'Second linked chapter', 'Acknowledgments group']);
        expect(document.querySelectorAll('.playable-chapter')).toHaveLength(2);
        expect(document.querySelector('.playable-chapter.active .chapter-label').textContent)
            .toBe('First linked chapter');
        expect(document.querySelector('.chapter-group').classList.contains('expanded')).toBe(true);
        expect(document.getElementById('prevChapter').disabled).toBe(true);
        expect(document.getElementById('nextChapter').disabled).toBe(false);
        expect(browser.storage.local.set.mock.lastCall[0].pendingTitle).toBe('First linked chapter');

        const writesBefore = browser.storage.local.set.mock.calls.length;
        document.querySelector('.chapter-group-label').click();
        await tick();
        expect(browser.storage.local.set).toHaveBeenCalledTimes(writesBefore);

        document.getElementById('nextChapter').click();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length < 2; i++) await tick();
        expect(browser.storage.local.set.mock.lastCall[0].pendingTitle).toBe('Second linked chapter');
        expect(document.getElementById('nextChapter').disabled).toBe(true);
    });

    test('percent-encoded publisher anchor selects the Unicode DOM ID rather than the first block', async () => {
        const candidate = createMockBook('Book A');
        candidate.navigation.toc[0].href = 'start.xhtml#caf%C3%A9';
        candidate.sections[0].load.mockResolvedValue(
            new DOMParser().parseFromString(
                '<body><p>Prelude sentence.</p><h2 id="café">Café chapter.</h2></body>',
                'text/html'));
        books.push(candidate);
        selectFile('encoded-anchor.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();
        expect(browser.storage.local.set.mock.lastCall[0].pendingStartIndex).toBe(1);
        expect(document.getElementById('chapterError').hidden).toBe(true);
    });

    test('playback progress matches encoded publisher anchors and updates the reader title', async () => {
        const candidate = createMockBook('Book A');
        candidate.navigation.toc = [
            { href: 'start.xhtml', label: 'Chapter beginning' },
            { href: 'start.xhtml#caf%C3%A9', label: 'Café subsection' },
        ];
        candidate.sections[0].load.mockResolvedValue(
            new DOMParser().parseFromString(
                '<body><p>Prelude sentence.</p><h2 id="café">Café chapter.</h2></body>',
                'text/html'));
        books.push(candidate);
        selectFile('encoded-progress.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();
        expect(document.querySelector('.playable-chapter.active').dataset.href).toBe('start.xhtml');
        const next = document.querySelector('[data-href="start.xhtml#caf%C3%A9"]');
        next.scrollIntoView = jest.fn();
        acknowledgeCurrentChapter();
        emitReadingProgress(1);

        expect(document.querySelector('.playable-chapter.active')).toBe(next);
        expect(document.getElementById('prevChapter').disabled).toBe(false);
        expect(document.getElementById('nextChapter').disabled).toBe(true);
        expect(messages).toContainEqual({ type: 'UPDATE_TITLE', title: 'Café subsection' });
        expect(next.scrollIntoView).toHaveBeenCalledTimes(1);
    });

    test('malformed publisher fragments cannot block progress matching later valid anchors', async () => {
        const candidate = createMockBook('Book A');
        candidate.navigation.toc = [
            { href: 'start.xhtml', label: 'Chapter beginning' },
            { href: 'start.xhtml#bad%ZZ', label: 'Malformed anchor' },
            { href: 'start.xhtml#caf%C3%A9', label: 'Correct anchor' },
        ];
        candidate.sections[0].load.mockResolvedValue(
            new DOMParser().parseFromString(
                '<body><p>Prelude sentence.</p><h2 id="café">Café chapter.</h2></body>',
                'text/html'));
        books.push(candidate);
        selectFile('malformed-progress.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();
        const validItem = document.querySelector('[data-href="start.xhtml#caf%C3%A9"]');
        validItem.scrollIntoView = jest.fn();
        acknowledgeCurrentChapter();
        emitReadingProgress(1);

        expect(document.querySelector('.playable-chapter.active')).toBe(validItem);
        expect(messages).toContainEqual({ type: 'UPDATE_TITLE', title: 'Correct anchor' });
        expect(browser.storage.local.set).toHaveBeenCalledTimes(1);
    });

    test('stale prior-chapter progress cannot enable Add bookmark after a new chapter request', async () => {
        const candidate = createMockBook('Book A');
        candidate.sections[1].load.mockResolvedValue(
            new DOMParser().parseFromString(
                '<body><img src="plate.png" alt="plate"></body>', 'text/html'));
        books.push(candidate);
        selectFile('stale-progress.epub').succeed();
        await expectLoaded('Book A');
        const firstRevision = acknowledgeCurrentChapter();
        emitReadingProgress(0, { revision: firstRevision });
        expect(document.getElementById('addBookmark').disabled).toBe(false);

        document.querySelector('[data-href="next.xhtml"]').click();
        for (let i = 0; i < 40 && !browser.storage.local.set.mock.calls
            .some(([value]) => value.pendingTitle === 'Book A 2'); i++) await tick();
        expect(browser.storage.local.set.mock.calls
            .some(([value]) => value.pendingTitle === 'Book A 2')).toBe(true);
        expect(document.getElementById('addBookmark').disabled).toBe(true);

        // Late event from the prior acknowledged revision must not fence Add.
        emitReadingProgress(0, { revision: firstRevision });
        expect(document.getElementById('addBookmark').disabled).toBe(true);

        // Untagged progress (no revision) is also ignored.
        const frame = document.getElementById('playerFrame');
        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_READING_PROGRESS', blockIndex: 0 },
            source: frame.contentWindow,
            origin: window.location.origin,
        }));
        expect(document.getElementById('addBookmark').disabled).toBe(true);
    });

    test('malformed publisher anchor escapes warn and fall back without aborting playback', async () => {
        const candidate = createMockBook('Book A');
        candidate.navigation.toc[0].href = 'start.xhtml#bad%ZZ';
        books.push(candidate);
        selectFile('malformed-anchor.epub').succeed();
        for (let i = 0; i < 30 && browser.storage.local.set.mock.calls.length === 0; i++) await tick();
        expect(browser.storage.local.set.mock.lastCall[0].pendingStartIndex).toBe(0);
        expect(document.getElementById('chapterError').hidden).toBe(false);
        expect(document.getElementById('chapterError').textContent)
            .toContain('requested chapter anchor could not be found');
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
    });

    test('missing EPUB TOC anchor warns visibly and falls back to chapter start', async () => {
        const candidate = createMockBook('Book A');
        candidate.navigation.toc[0].href = 'start.xhtml#absent';
        books.push(candidate);
        selectFile('book-a.epub').succeed();
        await expectLoaded('Book A');
        expect(document.getElementById('chapterError').hidden).toBe(false);
        expect(document.getElementById('chapterError').textContent)
            .toContain('requested chapter anchor could not be found');
        const lastWrite = browser.storage.local.set.mock.lastCall[0];
        expect(lastWrite.pendingStartIndex).toBe(0);
        document.getElementById('nextChapter').click();
        expect(document.getElementById('chapterError').hidden).toBe(true);
    });

    test('does not dismiss picker until both file read and EPUB ready/TOC scan finish', async () => {
        const ready = deferred();
        books.push(createMockBook('Book A', ready.promise));
        const reader = selectFile('book-a.epub');
        expect(reader.readyState).toBe(FileReader.LOADING);
        expect(document.getElementById('loadingStatus').style.display).toBe('block');
        expect(document.getElementById('filePickerOverlay').style.display).toBe('block');
        expect(ePub).not.toHaveBeenCalled();

        reader.succeed();
        await tick();
        expect(ePub).toHaveBeenCalledTimes(1);
        expect(document.getElementById('filePickerOverlay').style.display).toBe('block');

        ready.resolve();
        await expectLoaded('Book A');
        expect(document.getElementById('errorMsg').style.display).toBe('none');
    });

    test('read errors are shown to the user without dismissing the picker', async () => {
        const reader = selectFile('bad.epub');
        reader.fail('Disk read failure');
        await tick();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('block');
        expect(document.getElementById('loadingStatus').style.display).toBe('none');
        expect(document.getElementById('errorMsg').textContent).toContain('Disk read failure');
        expect(document.getElementById('errorMsg').style.display).toBe('block');
        expect(ePub).not.toHaveBeenCalled();
        expect(messages).toEqual([]);
    });

    test('invalid EPUB open() failure propagates even when ready never settles', async () => {
        const neverReady = deferred();
        const badBook = createMockBook('Invalid', neverReady.promise);
        badBook.open.mockRejectedValueOnce(new Error('Invalid ZIP or missing container'));
        books.push(badBook);
        const reader = selectFile('corrupt.epub');
        reader.succeed();
        await tick();
        await tick();
        expect(ePub).toHaveBeenCalledWith();
        expect(badBook.open).toHaveBeenCalledWith(expect.any(ArrayBuffer));
        expect(document.getElementById('filePickerOverlay').style.display).toBe('block');
        expect(document.getElementById('errorMsg').textContent)
            .toContain('Invalid ZIP or missing container');
        expect(document.getElementById('loadingStatus').style.display).toBe('none');
        expect(document.querySelectorAll('.chapter-item')).toHaveLength(0);
    });

    test('rejection of ready after successful open also reports the failure', async () => {
        const failed = deferred();
        const badBook = createMockBook('Invalid', failed.promise);
        books.push(badBook);
        const reader = selectFile('corrupt.epub');
        reader.succeed();
        await tick();
        expect(badBook.open).toHaveBeenCalledTimes(1);
        failed.reject(new Error('Invalid EPUB metadata'));
        await tick();
        expect(document.getElementById('filePickerOverlay').style.display).toBe('block');
        expect(document.getElementById('errorMsg').textContent)
            .toContain('Invalid EPUB metadata');
        expect(document.getElementById('loadingStatus').style.display).toBe('none');
        expect(document.querySelectorAll('.chapter-item')).toHaveLength(0);
    });

    test('new selection aborts an older pending read without displaying its error', async () => {
        books.push(createMockBook('Book B'));
        const first = selectFile('old.epub');
        const second = selectFile('new.epub');
        expect(first.readyState).toBe(2);
        expect(second.readyState).toBe(1);
        second.succeed();
        await expectLoaded('Book B');
        expect(ePub).toHaveBeenCalledTimes(1);
        expect(document.getElementById('file-name-display').textContent).toBe('new.epub');
        expect(document.getElementById('errorMsg').style.display).toBe('none');
    });

    test('old book readiness cannot replace newer successful book', async () => {
        const oldReady = deferred();
        books.push(createMockBook('Book A', oldReady.promise), createMockBook('Book B'));
        const oldReader = selectFile('a.epub');
        oldReader.succeed();
        await tick(); // A is now waiting for EPUB ready.
        const newReader = selectFile('b.epub');
        newReader.succeed();
        await expectLoaded('Book B');

        oldReady.resolve();
        await tick();
        await tick();
        expect(document.querySelector('.chapter-label').textContent).toBe('Book B 1');
        // Only document writes: a reading position from an earlier test can be saved here late.
        const titles = browser.storage.local.set.mock.calls
            .filter(([value]) => 'pendingTitle' in value).map(([value]) => value.pendingTitle);
        expect(titles).toEqual(['Book B 1']);
        expect(document.getElementById('file-name-display').textContent).toBe('b.epub');
        expect(messages).toEqual(['KOKORO_READER_RELOAD']);
    });

    test('opt-in scanning unloads all scanned spine documents and played chapter DOMs', async () => {
        const a = createMockBook('Book A');
        document.getElementById('scanDocumentHeadings').checked = true;
        books.push(a);
        selectFile('book.epub').succeed();
        await expectLoaded('Book A');
        // TOC scans both sections, then the automatically selected first
        // chapter reloads section 0 for its content. Neither DOM is retained.
        expect(a.sections[0].load).toHaveBeenCalledTimes(2);
        expect(a.sections[1].load).toHaveBeenCalledTimes(1);
        expect(a.sections[0].unload).toHaveBeenCalledTimes(2);
        expect(a.sections[1].unload).toHaveBeenCalledTimes(1);
        expect(a.destroy).not.toHaveBeenCalled();
    });

    test('old archive is destroyed only after replacement chapter reaches player', async () => {
        const a = createMockBook('Book A');
        const b = createMockBook('Book B');
        const nextReady = deferred();
        b.sections[0].load.mockImplementationOnce(() => nextReady.promise);
        books.push(a, b);
        selectFile('book-a.epub').succeed();
        await expectLoaded('Book A');
        messages.length = 0;
        selectFile('book-b.epub').succeed();
        // New B book/TOC commits, but its first chapter is still loading.
        for (let n = 0; n < 30 && document.querySelector('.chapter-label')?.textContent !== 'Book B 1'; n++) {
            await tick();
        }
        expect(document.querySelector('.chapter-label').textContent).toBe('Book B 1');
        expect(a.destroy).not.toHaveBeenCalled();
        nextReady.resolve(documentWithText('First B chapter'));
        for (let n = 0; n < 30 && messages.length === 0; n++) await tick();
        expect(messages).toEqual(['KOKORO_READER_RELOAD']);
        // Merely posting RELOAD_DATA is not proof the iframe is finished.
        expect(a.destroy).not.toHaveBeenCalled();
        acknowledgeCurrentChapter();
        for (let n = 0; n < 30 && a.destroy.mock.calls.length === 0; n++) await tick();
        expect(a.destroy).toHaveBeenCalledTimes(1);
        expect(b.destroy).not.toHaveBeenCalled();
    });

    test('abandoned and failed EPUB candidates release their archives', async () => {
        const firstOpen = deferred();
        const abandoned = createMockBook('Abandoned');
        abandoned.open.mockImplementation(() => firstOpen.promise);
        const current = createMockBook('Current');
        const broken = createMockBook('Broken');
        broken.open.mockRejectedValue(new Error('Corrupt archive'));
        books.push(abandoned, current, broken);

        selectFile('abandoned.epub').succeed();
        await tick(); // its open() has begun
        selectFile('current.epub').succeed();
        await expectLoaded('Current');
        firstOpen.resolve();
        await tick();
        expect(abandoned.destroy).toHaveBeenCalledTimes(1);
        expect(current.destroy).not.toHaveBeenCalled();

        // A subsequent corrupt replacement must not release the active book.
        selectFile('corrupt.epub').succeed();
        await tick();
        expect(broken.destroy).toHaveBeenCalledTimes(1);
        expect(current.destroy).not.toHaveBeenCalled();
        expect(document.querySelector('.chapter-label').textContent).toBe('Current 1');
    });

    test('retired book waits for an in-progress chapter before releasing archive', async () => {
        const a = createMockBook('Book A');
        const b = createMockBook('Book B');
        books.push(a, b);
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');
        const oldChapter = deferred();
        a.sections[1].load.mockImplementationOnce(() => oldChapter.promise);
        document.getElementById('nextChapter').click();
        await tick();
        selectFile('b.epub').succeed();
        for (let n = 0; n < 30 &&
            !messages.some((_, index) => index >= 1); n++) await tick();
        expect(document.querySelector('.chapter-label').textContent).toBe('Book B 1');
        expect(a.destroy).not.toHaveBeenCalled();
        acknowledgeCurrentChapter();
        // The iframe acknowledged B, but A still has a section.load() in flight.
        expect(a.destroy).not.toHaveBeenCalled();
        oldChapter.resolve(documentWithText('Old chapter finish'));
        for (let n = 0; n < 30 && a.destroy.mock.calls.length === 0; n++) await tick();
        expect(a.destroy).toHaveBeenCalledTimes(1);
        // The now-stale old chapter never reloads its text into the player.
        // Progress upserts share storage.local.set and have no pendingTitle.
        expect(browser.storage.local.set.mock.calls.every(([value]) =>
            !value.pendingTitle || !value.pendingTitle.startsWith('Book A 2'))).toBe(true);
    });

    test('chapter-load failure is visible after the file picker has been dismissed', async () => {
        const a = createMockBook('Book A');
        books.push(a);
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');

        const chapterError = document.getElementById('chapterError');
        const picker = document.getElementById('filePickerOverlay');
        expect(picker.style.display).toBe('none');
        expect(chapterError.hidden).toBe(true);
        expect(chapterError.getAttribute('role')).toBe('alert');
        a.sections[1].load.mockRejectedValueOnce(new Error('Unable to read chapter section'));
        document.getElementById('nextChapter').click();
        for (let i = 0; i < 30 && chapterError.hidden; i++) await tick();
        expect(chapterError.hidden).toBe(false);
        expect(chapterError.textContent).toContain('Unable to read chapter section');
        // Loading a new chapter clears the reader-side alert; the picker is
        // never reopened to report normal chapter navigation errors.
        document.getElementById('prevChapter').click();
        expect(chapterError.hidden).toBe(true);
        expect(chapterError.textContent).toBe('');
        expect(picker.style.display).toBe('none');
    });

    test('late failures from abandoned chapter navigation cannot overwrite current alert', async () => {
        const a = createMockBook('Book A');
        books.push(a);
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');
        const oldSection = deferred();
        a.sections[1].load.mockImplementationOnce(() => oldSection.promise);
        document.getElementById('nextChapter').click();
        await tick();
        document.getElementById('prevChapter').click();
        await tick();
        oldSection.reject(new Error('Old chapter failure'));
        await tick();
        await tick();

        const alert = document.getElementById('chapterError');
        expect(alert.hidden).toBe(true);
        expect(alert.textContent).toBe('');
        expect(document.getElementById('filePickerOverlay').style.display).toBe('none');
        expect(browser.storage.local.set.mock.calls.every(([value]) =>
            !value.pendingTitle || !value.pendingTitle.startsWith('Book A 2'))).toBe(true);
    });

    test('old EPUB image blob URLs are revoked by value only after iframe acknowledgment', async () => {
        const a = createMockBook('Book A');
        const b = createMockBook('Book B');
        a.archive.urlCache = {
            'images/cover.png': 'blob:old-cover',
            'images/thumb.png': 'blob:old-cover',
            'images/chapter.png': 'blob:old-chapter',
            'styles/style.css': 'data:text/css;base64,YQ==',
        };
        b.archive.urlCache = { 'images/new.png': 'blob:new-cover' };
        books.push(a, b);
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');

        messages.length = 0;
        selectFile('b.epub').succeed();
        for (let i = 0; i < 30 && messages.length === 0; i++) await tick();
        expect(messages).toEqual(['KOKORO_READER_RELOAD']);
        expect(URL.revokeObjectURL).not.toHaveBeenCalled();
        expect(a.destroy).not.toHaveBeenCalled();

        // An untrusted/unrelated frame must not release any archive.
        acknowledgeCurrentChapter({ source: null });
        await tick();
        expect(a.destroy).not.toHaveBeenCalled();

        acknowledgeCurrentChapter();
        for (let i = 0; i < 30 && a.destroy.mock.calls.length === 0; i++) await tick();
        expect(a.destroy).toHaveBeenCalledTimes(1);
        expect(URL.revokeObjectURL.mock.calls.map(([url]) => url).sort())
            .toEqual(['blob:old-chapter', 'blob:old-cover']);
        expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:new-cover');
        expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('images/cover.png');

        // Duplicate acknowledgments cannot dispose already-released resources.
        acknowledgeCurrentChapter();
        await tick();
        expect(a.destroy).toHaveBeenCalledTimes(1);
        expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    });

    test('a stale reload acknowledgment never destroys the old archive', async () => {
        const a = createMockBook('Book A');
        const b = createMockBook('Book B');
        books.push(a, b);
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');
        // Progress upserts may be the latest storage.local.set — take the
        // last player reload revision, not mock.lastCall blindly.
        const priorRevision = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .filter(value => Number.isSafeInteger(value?.pendingReaderReloadRevision))
            .at(-1)?.pendingReaderReloadRevision;
        expect(Number.isSafeInteger(priorRevision)).toBe(true);

        messages.length = 0;
        selectFile('b.epub').succeed();
        for (let i = 0; i < 30 && messages.length === 0; i++) await tick();
        expect(messages).toEqual(['KOKORO_READER_RELOAD']);
        acknowledgeCurrentChapter({ revision: priorRevision });
        await tick();
        expect(a.destroy).not.toHaveBeenCalled();

        acknowledgeCurrentChapter();
        for (let i = 0; i < 30 && a.destroy.mock.calls.length === 0; i++) await tick();
        expect(a.destroy).toHaveBeenCalledTimes(1);
    });

    test('abandoned candidate image blobs are revoked before book disposal', async () => {
        const abandoned = createMockBook('Broken');
        abandoned.archive.urlCache = { 'cover.png': 'blob:abandoned-cover' };
        abandoned.open.mockRejectedValueOnce(new Error('EPUB opening failed'));
        books.push(abandoned);
        selectFile('broken.epub').succeed();
        await tick();
        expect(abandoned.destroy).toHaveBeenCalledTimes(1);
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:abandoned-cover');
        expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('cover.png');
    });

    test('reopening books does not multiply Previous/Next click handlers', async () => {
        const a = createMockBook('Book A');
        const b = createMockBook('Book B');
        books.push(a, b);
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');
        selectFile('b.epub').succeed();
        for (let n = 0; n < 30 && document.querySelector('.chapter-label')?.textContent !== 'Book B 1'; n++) await tick();
        expect(document.querySelector('.chapter-label').textContent).toBe('Book B 1');
        // Wait for the first B chapter's async storage write to finish.
        await tick();
        const before = b.sections[1].load.mock.calls.length;
        document.getElementById('nextChapter').click();
        for (let n = 0; n < 30 && b.sections[1].load.mock.calls.length === before; n++) await tick();
        expect(b.sections[1].load.mock.calls.length - before).toBe(1);
        expect(document.getElementById('errorMsg').style.display).toBe('none');
    });

    test('EPUB and text publish document-export availability; export keeps preface text', async () => {
        const names = ['preface.xhtml', 'ch1.xhtml'];
        const sections = names.map((href, index) => ({
            href, url: href, index,
            load: jest.fn(async () => {
                if (href === 'preface.xhtml') {
                    return new DOMParser().parseFromString(
                        '<html><body><p>Preface hello.</p>' +
                        '<img src="cover.png" alt="">' +
                        '</body></html>', 'text/html');
                }
                return documentWithText('Chapter one body.');
            }),
            unload: jest.fn(),
        }));
        const book = createBookFromSections(
            sections, [{ label: 'Chapter 1', href: 'ch1.xhtml' }]);
        books.push(book);
        selectFile('prefaced.epub').succeed();
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        expect(messages).toContain('KOKORO_READER_RELOAD');
        const epubWrite = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .find(value => Number.isSafeInteger(value?.pendingReaderReloadRevision));
        expect(epubWrite.pendingDocumentExportAvailable).toBe(true);
        const revision = acknowledgeCurrentChapter();

        const { responses } = installDocumentExportListener();
        await requestDocumentExport('exp-1', revision, responses);
        expect(responses).toHaveLength(1);
        expect(responses[0].ok).toBe(true);
        expect(responses[0].chapters.map(c => c.label)).toEqual([
            'Front matter', 'Chapter 1',
        ]);
        expect(responses[0].chapters[0].blocks.map(b => b.content).join(' '))
            .toContain('Preface hello.');
        // Text-only export: no original markup / data-URI HTML payloads.
        expect(responses[0].chapters[0].blocks.every(b =>
            typeof b.html === 'string' &&
            !b.html.includes('<img') &&
            b.html === b.content
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;'))).toBe(true);
        expect(book.archive.createUrl).not.toHaveBeenCalled();

        const bytes = new (require('util').TextEncoder)().encode('Plain text book.');
        selectFile('plain.txt', 'text/plain').succeed(bytes.buffer);
        for (let i = 0; i < 40 &&
            !browser.storage.local.set.mock.calls.some(([value]) =>
                value.pendingTitle === 'plain.txt');
            i++) await tick();
        const textWrite = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .find(value => value.pendingTitle === 'plain.txt');
        expect(textWrite.pendingDocumentExportAvailable).toBe(true);
    });

    test('document export strips large non-speech markup from chapter blocks', async () => {
        const huge = 'data:image/png;base64,' + 'A'.repeat(50_000);
        const sections = [{
            href: 'ch1.xhtml', url: 'ch1.xhtml', index: 0,
            load: jest.fn(async () => new DOMParser().parseFromString(
                '<html><body><p>Hi<img src="' + huge + '"><br>there</p></body></html>',
                'text/html')),
            unload: jest.fn(),
        }];
        const book = createBookFromSections(
            sections, [{ label: 'One', href: 'ch1.xhtml' }]);
        books.push(book);
        selectFile('markup.epub').succeed();
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        const revision = acknowledgeCurrentChapter();
        // Playback may resolve images; reset before measuring export work.
        book.archive.createUrl.mockClear();
        const { responses } = installDocumentExportListener();
        await requestDocumentExport('markup-1', revision, responses);
        expect(responses).toHaveLength(1);
        expect(responses[0].ok).toBe(true);
        const payload = JSON.stringify(responses[0].chapters);
        expect(payload.length).toBeLessThan(500);
        expect(responses[0].chapters[0].blocks[0].content).toBe('Hi there');
        expect(responses[0].chapters[0].blocks[0].html).toBe('Hi there');
        expect(book.archive.createUrl).not.toHaveBeenCalled();
    });

    describe('EPUB chapters that are not well-formed XML (#375)', () => {
        const damaged = (rest) => '<?xml version="1.0"?>\n<!DOCTYPE html>\n' +
            '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Page title</title><script/></head><body>' +
            `<h1><a id="top"/>One</h1><p>The first part is fine.</p>${rest}</body></html>`;
        const message = '<parsererror xmlns="http://www.w3.org/1999/xhtml">' +
            '<h3>This page contains the following errors:</h3><div>error on line 3</div></parsererror>';
        const inFirefox = () => message;
        const inChromium = () => '<html xmlns="http://www.w3.org/1999/xhtml"><head/><body>' + message +
            '<h1>One</h1><p>The first part is fine.</p></body></html>';

        async function openBook(markup, parsed, { scan = false } = {}) {
            const parse = (xml) => new DOMParser().parseFromString(xml, 'application/xhtml+xml');
            const sections = ['one.xhtml', 'two.xhtml'].map((href, index) => ({
                href, url: href, index,
                load: jest.fn(async () => (index ? documentWithText('Two.') : parse(parsed()).documentElement)),
                unload: jest.fn(),
            }));
            const book = createBookFromSections(sections,
                [{ label: 'One', href: 'one.xhtml' }, { label: 'Two', href: 'two.xhtml' }]);
            book.archive.getText = jest.fn(async (path) => (path === '/one.xhtml' ? markup : null));
            book.archive.handleResponse = jest.fn((xml) => parse(xml === markup ? parsed() : xml));
            book.archive.zip.file = jest.fn((path) => ({
                internalStream: () => createArchiveStream(async () => null, path === 'one.xhtml'
                    ? markup : '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Two.</p></body></html>'),
            }));
            books.push(book);
            document.getElementById('scanDocumentHeadings').checked = scan;
            selectFile('damaged.epub').succeed();
            for (let n = 0; n < 40 && !playedContent(); n++) await tick();
            return book;
        }
        // The reader also stores its reading position, sometimes after the chapter.
        const playedContent = () => browser.storage.local.set.mock.calls
            .map(([stored]) => stored.pendingContent).findLast(Boolean);
        const played = () => playedContent()
            .map(({ content }) => content.replace(/\s+/g, ' ').trim());

        test.each([
            ['an unknown entity', '<p>It costs 5&nbsp;dollars.</p><p>The end.</p>', ['It costs 5 dollars.', 'The end.']],
            ['a bare &', '<p>Salt & pepper.</p><p>The end.</p>', ['Salt & pepper.', 'The end.']],
            ['an unclosed tag', '<p>Second part.<p>The end.</p>', ['Second part.', 'The end.']],
        ])('are played and exported in full: %s', async (_name, rest, expected) => {
            for (const parsed of [inFirefox, inChromium]) {
                browser.storage.local.set.mockClear();
                await openBook(damaged(rest), parsed);
                expect(played()).toEqual(['One', 'The first part is fine.', ...expected]);
                const { responses } = installDocumentExportListener();
                await requestDocumentExport('damaged', acknowledgeCurrentChapter(), responses);
                expect(responses[0].ok).toBe(true);
                expect(responses[0].chapters.map(({ blocks }) => blocks.map(({ content }) => content.replace(/\s+/g, ' '))))
                    .toEqual([['One', 'The first part is fine.', ...expected], ['Two.']]);
            }
        });

        test('show their own headings in the scanned contents', async () => {
            await openBook(damaged('<p>5&nbsp;dollars</p><h2>Prices</h2><p>The end.</p>'), inChromium, { scan: true });
            const labels = Array.from(document.querySelectorAll('.chapter-label'), el => el.textContent);
            expect(labels).toContain('Prices');
            expect(labels.join()).not.toMatch(/following errors/);
        });
    });

    test('document export enforces chapter cap including Front matter', async () => {
        const names = Array.from({ length: 100 }, (_, i) => 'c' + i + '.xhtml');
        names.unshift('preface.xhtml');
        const sections = names.map((href, index) => ({
            href, url: href, index,
            load: jest.fn(async () => documentWithText('Body ' + href)),
            unload: jest.fn(),
        }));
        const book = createBookFromSections(
            sections,
            names.slice(1).map((href, i) => ({
                label: 'Chapter ' + (i + 1), href,
            })),
        );
        books.push(book);
        selectFile('capped.epub').succeed();
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        const revision = acknowledgeCurrentChapter();
        const { responses } = installDocumentExportListener();
        await requestDocumentExport('cap-1', revision, responses, { ticks: 80 });
        expect(responses).toHaveLength(1);
        expect(responses[0].ok).toBe(false);
        expect(responses[0].error).toMatch(/chapter limit/i);
    });

    test('document export rejects stale revision while a replacement is committed', async () => {
        const a = createMockBook('Book A');
        const b = createMockBook('Book B');
        const nextReady = deferred();
        b.sections[0].load.mockImplementationOnce(() => nextReady.promise);
        books.push(a, b);
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');
        const priorRevision = acknowledgeCurrentChapter();

        messages.length = 0;
        selectFile('b.epub').succeed();
        for (let n = 0; n < 40 &&
            document.querySelector('.chapter-label')?.textContent !== 'Book B 1'; n++) {
            await tick();
        }
        expect(document.querySelector('.chapter-label').textContent).toBe('Book B 1');
        // B is committed but its first chapter load is still deferred — the
        // player still shows A. Export with A's revision must refuse B's spine.
        const { responses } = installDocumentExportListener();
        await requestDocumentExport('stale-1', priorRevision, responses, {
            ticks: 20,
        });
        expect(responses).toHaveLength(1);
        expect(responses[0].ok).toBe(false);
        expect(responses[0].error).toMatch(/replaced|wait/i);
        expect(a.destroy).not.toHaveBeenCalled();

        nextReady.resolve(documentWithText('First B chapter'));
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        acknowledgeCurrentChapter();
        for (let n = 0; n < 40 && a.destroy.mock.calls.length === 0; n++) await tick();
        expect(a.destroy).toHaveBeenCalledTimes(1);
    });

    test('retired book waits for in-flight document export section load', async () => {
        const a = createMockBook('Book A');
        const b = createMockBook('Book B');
        books.push(a, b);
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');
        const revision = acknowledgeCurrentChapter();

        a.sections[1].load.mockImplementation(() =>
            Promise.resolve(documentWithText('A chapter two')));
        const { exportLoad, responses } =
            await beginDeferredSectionExport(a, 'hold-1', revision);

        messages.length = 0;
        selectFile('b.epub').succeed();
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        expect(messages).toContain('KOKORO_READER_RELOAD');
        acknowledgeCurrentChapter();
        // Yield so releaseRetiredBooks' async settle can run while export
        // still owns the deferred section.load — destroy must wait.
        for (let n = 0; n < 10; n++) await tick();
        expect(a.destroy).not.toHaveBeenCalled();
        exportLoad.resolve(documentWithText('Held A chapter'));
        for (let n = 0; n < 40 &&
            (a.destroy.mock.calls.length === 0 ||
                !responses.some(r => r.requestId === 'hold-1'));
            n++) await tick();
        expect(a.destroy).toHaveBeenCalledTimes(1);
        // Source invalidation must still deliver a terminal error (not hang Save).
        const hold = responses.find(r => r.requestId === 'hold-1');
        expect(hold).toEqual(expect.objectContaining({
            ok: false,
            error: expect.stringMatching(/replaced|wait/i),
        }));
    });

    test('deferred export gets a terminal error when replacement chapter fails', async () => {
        const a = createMockBook('Book A');
        const b = createMockBook('Book B');
        books.push(a, b);
        selectFile('a.epub').succeed();
        await expectLoaded('Book A');
        const revision = acknowledgeCurrentChapter();

        const { exportLoad, responses } =
            await beginDeferredSectionExport(a, 'fail-replace-1', revision);

        // B commits, but its first chapter cannot be loaded. The player gets an
        // empty one (#376), which is not acknowledged here.
        b.sections[0].load.mockRejectedValueOnce(
            new Error('Unable to read replacement chapter'));
        messages.length = 0;
        selectFile('b.epub').succeed();
        for (let n = 0; n < 40 &&
            document.querySelector('.chapter-label')?.textContent !== 'Book B 1';
            n++) {
            await tick();
        }
        expect(document.querySelector('.chapter-label').textContent).toBe('Book B 1');
        const chapterError = document.getElementById('chapterError');
        for (let i = 0; i < 40 && chapterError.hidden; i++) await tick();
        expect(chapterError.hidden).toBe(false);

        exportLoad.resolve(documentWithText('Held A chapter'));
        for (let n = 0; n < 40 &&
            !responses.some(r => r.requestId === 'fail-replace-1');
            n++) await tick();
        const failed = responses.find(r => r.requestId === 'fail-replace-1');
        expect(failed).toEqual(expect.objectContaining({
            ok: false,
            error: expect.stringMatching(/replaced|wait/i),
        }));
        // No successful ACK means A stays until a later successful reload.
        expect(a.destroy).not.toHaveBeenCalled();
    });

    test('cancel then restart serializes document export section loads', async () => {
        const { sections, revision } = await openTwoChapterExportBook('serial.epub');
        const { firstHold, frame, responses } =
            await beginHeldDocumentExport(sections, revision, 'serial-1');

        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_EXPORT_DOCUMENT_CANCEL', requestId: 'serial-1' },
            source: frame.contentWindow,
            origin: window.location.origin,
        }));

        sections[0].load.mockImplementation(
            async () => documentWithText('One again'));
        await requestDocumentExport('serial-2', revision, responses, { ticks: 5 });
        // Prior collector still owns the deferred load — restart must wait.
        expect(sections[0].load).toHaveBeenCalledTimes(1);

        firstHold.resolve(documentWithText('Cancelled One'));
        for (let n = 0; n < 60 &&
            !responses.some(r => r.requestId === 'serial-2' && r.ok === true);
            n++) {
            await tick();
        }
        expect(responses.some(r => r.requestId === 'serial-1')).toBe(false);
        const second = responses.find(r => r.requestId === 'serial-2');
        expect(second).toEqual(expect.objectContaining({ ok: true }));
        // Second collector runs only after the first load settles.
        expect(sections[0].load.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    test('cancelled document export does not continue loading or send a response', async () => {
        const { sections, revision } = await openTwoChapterExportBook('cancel-only.epub');
        const { firstHold, frame, responses } =
            await beginHeldDocumentExport(sections, revision, 'cancel-only-1');

        window.dispatchEvent(new MessageEvent('message', {
            data: { type: 'KOKORO_EXPORT_DOCUMENT_CANCEL', requestId: 'cancel-only-1' },
            source: frame.contentWindow,
            origin: window.location.origin,
        }));

        firstHold.resolve(documentWithText('Cancelled One'));
        for (let n = 0; n < 30; n++) await tick();

        expect(sections[1].load).not.toHaveBeenCalled();
        expect(responses.some(r => r.requestId === 'cancel-only-1')).toBe(false);
    });

    test.each(['retry', 'replace'])(
        'a stalled ZIP stream is stopped without waiting for it to finish (%s)',
        async nextAction => {
            const { book, sections, revision } =
                await openTwoChapterExportBook('timeout.epub');
            const stream = createArchiveStream();
            book.archive.zip.file.mockReturnValueOnce({
                internalStream: () => stream,
            });
            const { responses } = installDocumentExportListener({ trackMessages: true });

            jest.useFakeTimers();
            try {
                await requestDocumentExport('timeout-1', revision, responses, { ticks: 0 });
                await jest.advanceTimersByTimeAsync(1001);
                expect(responses).toEqual([expect.objectContaining({
                    requestId: 'timeout-1',
                    ok: false,
                    error: expect.stringMatching(/timed out/i),
                })]);
                expect(stream.resume).toHaveBeenCalledTimes(1);
                expect(stream.pause).toHaveBeenCalledTimes(1);
                expect(book.archive.handleResponse).not.toHaveBeenCalled();
                expect(sections[0].load).not.toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }

            responses.length = 0;
            if (nextAction === 'replace') {
                const replacement = createMockBook('Replacement');
                books.push(replacement);
                messages.length = 0;
                selectFile('replacement.epub').succeed();
                await expectLoaded('Replacement');
                const newRevision = acknowledgeCurrentChapter();
                await requestDocumentExport('replacement-export', newRevision, responses);
                expect(book.destroy).toHaveBeenCalledTimes(1);
            } else {
                await requestDocumentExport('timeout-2', revision, responses);
            }
            expect(responses).toEqual([expect.objectContaining({ ok: true })]);

            const parsedSections = book.archive.handleResponse.mock.calls.length;
            stream.emit('data', new TextEncoder().encode(
                '<html><body><p>Late data.</p></body></html>'));
            stream.emit('end');
            await tick();
            expect(book.archive.handleResponse).toHaveBeenCalledTimes(parsedSections);
            expect(responses).toHaveLength(1);
        },
    );

    test('a ZIP stream read error is returned immediately', async () => {
        const { book, revision } = await openTwoChapterExportBook('corrupt.epub');
        const stream = createArchiveStream(async () => {
            throw new Error('Unable to decompress section');
        });
        book.archive.zip.file.mockReturnValueOnce({ internalStream: () => stream });
        const { responses } = installDocumentExportListener();
        await requestDocumentExport('corrupt-1', revision, responses);
        expect(responses).toEqual([expect.objectContaining({
            requestId: 'corrupt-1',
            ok: false,
            error: 'Unable to decompress section',
        })]);
    });

    async function openEpubWithAuxiliarySection({ href, mediaType, markup }) {
        const JSZip = require('jszip');
        const Book = require('epubjs/lib/book').default;
        const zip = new JSZip();
        const xhtml = body => '<html xmlns="http://www.w3.org/1999/xhtml">' +
            '<head><title>Chapter</title></head><body>' + body + '</body></html>';
        zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
        zip.file('META-INF/container.xml',
            '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">' +
            '<rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/>' +
            '</rootfiles></container>');
        zip.file('OPS/book.opf', `
            <package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
                <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                    <dc:identifier id="id">urn:example:auxiliary-section</dc:identifier>
                    <dc:title>Export fixture</dc:title><dc:language>en</dc:language>
                    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
                </metadata>
                <manifest>
                    <item id="aux" href="${href}" media-type="${mediaType}"/>
                    <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
                    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
                </manifest>
                <spine><itemref idref="aux" linear="no"/><itemref idref="chapter"/></spine>
            </package>`);
        zip.file('OPS/nav.xhtml', xhtml(
            '<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc">' +
            '<ol><li><a href="chapter.xhtml">Chapter</a></li></ol></nav>'));
        zip.file('OPS/chapter.xhtml', xhtml('<p>This is the readable chapter.</p>'));
        zip.file('OPS/' + href, markup);
        const bytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
        const book = new Book({ replacements: 'none' });
        books.push(book);
        selectFile('auxiliary.epub').succeed(bytes);
        for (let n = 0; n < 100 && messages.length === 0; n++) await tick();
        expect(messages).toContain('KOKORO_READER_RELOAD');
        return { book, bytes, revision: acknowledgeCurrentChapter() };
    }

    test.each([false, true])('exports the XHTML after a standalone SVG (visible text: %s)',
        async hasText => {
            const visibleText = 'Readable SVG label.';
            const { revision } = await openEpubWithAuxiliarySection({
                href: hasText ? 'labels.xml' : 'cover.svg',
                mediaType: 'image/svg+xml',
                markup: '<svg xmlns="http://www.w3.org/2000/svg">' +
                    '<defs><text>Unused label.</text></defs><rect width="20" height="20"/>' +
                    (hasText ? '<text><tspan>' + visibleText + '</tspan></text>' : '') +
                    '</svg>',
            });
            const { responses } = installDocumentExportListener();
            await requestDocumentExport('svg-cover', revision, responses);
            expect(responses).toEqual([expect.objectContaining({ ok: true })]);
            const chapters = responses[0].chapters.map(chapter =>
                [chapter.label, chapter.blocks.map(block => block.content)]);
            const expected = [['Chapter', ['This is the readable chapter.']]];
            if (hasText) expected.unshift(['Front matter', [visibleText]]);
            expect(chapters).toEqual(expected);
        },
    );

    test('rejects oversized decompressed EPUB markup before parsing it', async () => {
        // Non-ASCII comments exceed the byte limit while their character count
        // and the only speakable sentence would both fit their respective caps.
        const padding = 'é'.repeat(MAX_EPUB_EXPORT_SECTION_BYTES / 2);
        const { book, bytes, revision } = await openEpubWithAuxiliarySection({
            href: 'oversized.xhtml',
            mediaType: 'application/xhtml+xml',
            markup: '<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
                '<p>Small amount of text.</p><!--' + padding + '--></body></html>',
        });
        expect(bytes.byteLength).toBeLessThan(128 * 1024);
        const parse = jest.spyOn(book.archive, 'handleResponse');
        const { responses } = installDocumentExportListener();
        await requestDocumentExport('oversized-section', revision, responses, { ticks: 100 });
        expect(responses).toEqual([expect.objectContaining({
            requestId: 'oversized-section',
            ok: false,
            error: expect.stringMatching(/oversized\.xhtml.*8 MiB decompressed limit/),
        })]);
        expect(parse).not.toHaveBeenCalled();
    });

    test('entire EPUB export speaks continuation symbols like chapter playback', async () => {
        const pages = [
            ['start.xhtml', '<p>The temperature must remain</p><p>&lt;</p>'],
            ['continued page.xhtml', '<p>5 degrees.</p><p>The label ends here</p>'],
            ['next.xhtml', '<p>next chapter.</p>'],
        ];
        const makeMarkup = markup =>
            '<html xmlns="http://www.w3.org/1999/xhtml"><body>' + markup + '</body></html>';
        const sections = pages.map(([href, markup], index) => ({
            href, url: encodeURI(href), index,
            load: jest.fn(async () => new DOMParser().parseFromString(
                makeMarkup(markup), 'application/xhtml+xml')),
            unload: jest.fn(),
        }));
        const book = createBookFromSections(sections, [
            { label: 'One', href: sections[0].href },
            { label: 'Two', href: sections[2].href },
        ]);
        const JSZip = require('jszip');
        const zip = new JSZip();
        for (const [href, markup] of pages) {
            zip.file('OPS/' + href, makeMarkup(markup));
        }
        const Archive = require('epubjs/lib/archive').default;
        const archive = new Archive();
        await archive.open(await zip.generateAsync({
            type: 'arraybuffer', compression: 'DEFLATE',
        }));
        book.resolve = href => '/OPS/' + href;
        book.archive = archive;
        books.push(book);
        selectFile('continuation.epub').succeed();
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        const revision = acknowledgeCurrentChapter();
        const playback = latestPlayerReloadWrite().pendingContent;
        for (const section of sections) section.load.mockClear();
        const { responses } = installDocumentExportListener();
        await requestDocumentExport('continuation', revision, responses);
        expect(responses).toHaveLength(1);
        expect(responses[0].ok).toBe(true);
        expect(responses[0].chapters.map(chapter => chapter.label)).toEqual(['One', 'Two']);
        expect(responses[0].chapters[1].blocks[0].content).toBe('next chapter.');
        expect(sections.every(section => section.load.mock.calls.length === 0)).toBe(true);

        const { processContent } = require('../text-processor.js');
        const { flattenDocumentExportSentences } = require('../audio-export.js');
        const originalSanitizer = window.DOMPurify;
        window.DOMPurify = require('dompurify')(window);
        try {
            const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
            const expected = processContent(playback, segmenter).sentences.map(part => part.text);
            expect(expected[0]).toBe('The temperature must remain less than 5 degrees.');
            const exported = flattenDocumentExportSentences({
                chapters: [responses[0].chapters[0]], processContent, segmenter,
            });
            expect(exported.map(part => part.text)).toEqual(expected);
        } finally {
            window.DOMPurify = originalSanitizer;
        }
    });

    describe('EPUB text outside paragraphs (#348)', () => {
        /** Opens a one-chapter book and gives the blocks of the player and of the whole-document export. */
        function readChapter(markup, tocHref = 'c1.xhtml') {
            return readSections([['c1.xhtml', '<body>' + markup + '</body>']], tocHref);
        }

        /** The same for a chapter of several spine files, each given as [href, body element]. */
        async function readSections(files, tocHref) {
            const zip = new (require('jszip'))();
            const sections = files.map(([href, body], index) => {
                const page = '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
                    body + '</html>';
                zip.file('OPS/' + href, page);
                return {
                    href, url: href, index,
                    load: jest.fn(async () => new DOMParser().parseFromString(page, 'application/xhtml+xml')),
                    unload: jest.fn(),
                };
            });
            const book = createBookFromSections(sections, [{ label: 'One', href: tocHref }]);
            const archive = new (require('epubjs/lib/archive').default)();
            await archive.open(await zip.generateAsync({ type: 'arraybuffer' }));
            book.resolve = href => '/OPS/' + href;
            book.archive = archive;
            books.push(book);
            selectFile('loose.epub').succeed();
            for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
            const revision = acknowledgeCurrentChapter();
            const write = latestPlayerReloadWrite();
            const played = write.pendingContent;
            const { responses } = installDocumentExportListener();
            await requestDocumentExport('loose', revision, responses);
            expect(responses[0]).toMatchObject({ ok: true });
            return { played, exported: responses[0].chapters[0].blocks, startIndex: write.pendingStartIndex };
        }

        // Blocks without an end mark are joined with the next one, as paragraphs always were.
        const contents = blocks => blocks.map(block => block.content);

        /** What the player reads: the text of the block's HTML, with a space for a line break. */
        const spokenText = ({ html }) => {
            const { body } = new DOMParser().parseFromString(html, 'text/html');
            for (const br of body.querySelectorAll('br')) br.replaceWith(' ');
            return body.textContent;
        };

        test.each([
            ['paragraphs made with div', '<div>First one.</div><div>Second <i>one</i>.</div>',
                ['First one.', 'Second one.']],
            ['a table', '<table><tr><th>Name</th><th>Age</th></tr><tr><td>Ann</td><td><p>Ten</p></td></tr></table>',
                ['Name Age Ann Ten']],
            ['a definition list', '<dl><dt>Cat</dt><dd>A small animal.</dd></dl>', ['Cat A small animal.']],
            ['text around a paragraph', '<div>Before. <p>Inside.</p> After <b>it</b>.</div>',
                ['Before.', 'Inside.', 'After it.']],
            ['verse', '<div>Roses are red,<br/>violets are blue.</div>', ['Roses are red, violets are blue.']],
            ['text directly in the body', 'Start <em>here</em>.<p>Middle.</p>The end.',
                ['Start here.', 'Middle.', 'The end.']],
            ['a word with a part in italics', '<div>Read<em>er</em>.</div>', ['Reader.']],
            ['a word with a page break in it', '<div>An exam<span epub:type="pagebreak" id="p12"/>ple.</div>',
                ['An example.']],
            ['preformatted text and a caption',
                '<pre>One line.</pre><figure><figcaption>A map.</figcaption></figure>', ['One line.', 'A map.']],
            ['special characters', '<div>Tom &amp; Ann, 3 &lt; 5.</div>', ['Tom & Ann, 3 < 5.']],
            ['the text inside a widget',
                '<object type="application/x-quiz"><h2>Moon</h2><p>It is new.</p><ul><li>True.</li></ul></object><p>End.</p>',
                ['Moon', 'It is new.', 'True.', 'End.']],
        ])('reads %s once and in order', async (_name, markup, expected) => {
            const { played, exported } = await readChapter(markup);
            expect(contents(played)).toEqual(expected);
            expect(contents(exported)).toEqual(expected);
            expect(played.map(spokenText)).toEqual(expected);
        });

        test('leaves out page numbers, scripts and messages for old readers', async () => {
            const { played, exported } = await readChapter(
                '<div>One <span epub:type="pagebreak">12</span>two.<script>x()</script></div>' +
                '<div role="doc-pagebreak">13</div><style>p{}</style>' +
                '<video>Your reader has no video.</video><object><p>Nor <b>objects</b>.</p></object>' +
                '<div role="doc-pagebreak"><p>14</p></div><p>Last.</p>');
            expect(contents(played).join(' ')).toBe('One two. Last.');
            expect(contents(exported).join(' ')).toBe('One two. Last.');
        });

        test('leaves out content with the hidden attribute, as reading systems do not show it', async () => {
            const { played, exported } = await readChapter(
                '<nav epub:type="toc"><ol><li><a href="c1.xhtml">One</a></li></ol></nav>' +
                '<nav epub:type="landmarks" hidden=""><h2>Guide</h2><ol><li><a href="c1.xhtml">Start</a></li></ol></nav>' +
                '<nav epub:type="page-list" hidden="hidden"><ol><li><a href="c1.xhtml#p1">1</a></li></ol></nav>' +
                '<p hidden="">Not shown.</p><p>Shown <span hidden="">never </span>here.</p>' +
                '<div hidden="until-found">Found later.</div>');
            const expected = ['One', 'Shown here.', 'Found later.'];
            expect(contents(played)).toEqual(expected);
            expect(contents(exported)).toEqual(expected);
            expect(played.map(spokenText)).toEqual(expected);
        });

        test.each([
            ['an empty hidden element', 'ch2', 1],
            ['a hidden section', 'sec3', 2],
            ['a heading inside a hidden section', 'h3', 2],
            ['a named anchor inside a hidden section', 'n4', 2],
            ['a hidden span in a paragraph', 'a5', 3],
        ])('a link to %s still reaches the next shown block', async (_, anchor, startIndex) => {
            const { played, exported, startIndex: start } = await readChapter(
                '<p>Before.</p><span id="ch2" hidden=""></span><p>After.</p>' +
                '<section id="sec3" hidden=""><h2 id="h3">Hidden heading</h2><p><a name="n4">Hidden</a> text.</p></section>' +
                '<p>Next.</p><p>Last <span id="a5" hidden="">secret </span>one.</p>',
                'c1.xhtml#' + anchor);
            const expected = ['Before.', 'After.', 'Next.', 'Last one.'];
            expect(contents(played)).toEqual(expected);
            expect(contents(exported)).toEqual(expected);
            expect(played.map(spokenText)).toEqual(expected);
            expect(document.getElementById('chapterError').textContent).not.toContain('anchor could not be found');
            expect(document.getElementById('chapterError').hidden).toBe(true);
            expect(start).toBe(startIndex);
            expect(played.map(block => block.ids)).toEqual([[], ['ch2'], ['sec3', 'h3', 'n4'], ['a5']]);
        });

        test.each([
            ['hidden', ['Visible.']],
            ['until-found', ['Visible.', 'Hidden body.']],
        ])('leaves out a spine file whose body is %s, unless it can be found', async (value, expected) => {
            const { played, exported } = await readSections([
                ['c1.xhtml', '<body><p>Visible.</p></body>'],
                ['c2.xhtml', '<body hidden="' + value + '"><p>Hidden body.</p></body>'],
            ], 'c1.xhtml');
            expect(contents(played)).toEqual(expected);
            expect(contents(exported)).toEqual(expected);
        });

        test.each(['x', 'n', 'y', 'm'])('a link to the ID or the name %s of hidden content reaches the next block',
            async (anchor) => {
                const { played, startIndex } = await readChapter(
                    '<p>Before.</p><a id="x" name="n" hidden="">Hidden</a>' +
                    '<div hidden=""><a id="y" name="m">Hidden too</a></div><p>After.</p>',
                    'c1.xhtml#' + anchor);
                expect(contents(played)).toEqual(['Before.', 'After.']);
                expect(played[1].ids).toEqual(['x', 'n', 'y', 'm']);
                expect(startIndex).toBe(1);
                expect(document.getElementById('chapterError').hidden).toBe(true);
            });

        test('keeps the IDs of a hidden page-list with more entries than a call takes as arguments', async () => {
            // Engines limit how many arguments a call takes (about 120,000 in Node).
            // A real page-list that long is too slow here, so the limit is made smaller.
            const limit = 1000;
            const replaceWith = Element.prototype.replaceWith;
            const spy = jest.spyOn(Element.prototype, 'replaceWith').mockImplementation(function (...nodes) {
                if (nodes.length > limit) throw new RangeError('Maximum call stack size exceeded');
                return replaceWith.apply(this, nodes);
            });
            try {
                const count = limit * 2;
                let entries = '';
                for (let n = 1; n <= count; n++) entries += '<li id="p' + n + '"></li>';
                const { played, exported, startIndex } = await readChapter(
                    '<p>Before.</p><nav epub:type="page-list" hidden=""><ol>' + entries + '</ol></nav><p>After.</p>',
                    'c1.xhtml#p' + count);
                expect(contents(played)).toEqual(['Before.', 'After.']);
                expect(contents(exported)).toEqual(['Before.', 'After.']);
                expect(played[1].ids).toHaveLength(count);
                expect(startIndex).toBe(1);
            } finally {
                spy.mockRestore();
            }
        });

        test('keeps the blocks inside a quote or a list item apart', async () => {
            const { played, exported } = await readChapter(
                '<blockquote><p>First.</p><p>Second.</p></blockquote><ul><li>Outer<ul><li>Inner</li></ul></li></ul>');
            expect(contents(played)).toEqual(['First. Second.', 'Outer Inner']);
            expect(contents(exported)).toEqual(['First. Second.', 'Outer Inner']);
            expect(played[0].html).toContain('</p><p');
            expect(spokenText(played[0])).toBe('First. Second.');
        });

        test('keeps the ids of loose text and its container', async () => {
            const { played } = await readChapter(
                '<div id="part"><a id="mark"></a>Text <span id="word">here</span>.</div>');
            expect(played).toHaveLength(1);
            expect(played[0].ids).toEqual(['part', 'mark', 'word']);
        });
    });

    test('document export drops EPUB fragment identifiers from payload blocks', async () => {
        const hugeId = 'x'.repeat(80_000);
        const sections = [{
            href: 'c1.xhtml', url: 'c1.xhtml', index: 0,
            load: jest.fn(async () => new DOMParser().parseFromString(
                '<html><body><p id="' + hugeId + '">Speak.</p></body></html>',
                'text/html')),
            unload: jest.fn(),
        }];
        const book = createBookFromSections(
            sections, [{ label: 'One', href: 'c1.xhtml' }]);
        books.push(book);
        selectFile('ids.epub').succeed();
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        const revision = acknowledgeCurrentChapter();
        const { responses } = installDocumentExportListener();
        await requestDocumentExport('ids-1', revision, responses);
        expect(responses).toHaveLength(1);
        expect(responses[0].ok).toBe(true);
        const block = responses[0].chapters[0].blocks[0];
        expect(block.content).toBe('Speak.');
        expect(block).not.toHaveProperty('id');
        expect(block).not.toHaveProperty('ids');
        expect(JSON.stringify(responses[0].chapters).length).toBeLessThan(200);
    });

    test('sendToPlayer posts a session-scoped playback snapshot', async () => {
        const book = createMockBook('Book A');
        books.push(book);
        selectFile('scoped.epub').succeed();
        await expectLoaded('Book A');
        const write = latestPlayerReloadWrite();
        const sessionId = write.pendingReaderSessionId;
        expect(typeof sessionId).toBe('string');
        const frame = document.getElementById('playerFrame');
        expect(frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
            type: 'KOKORO_READER_RELOAD',
            snapshot: expect.objectContaining({
                pendingTitle: 'Book A 1',
                pendingReaderSessionId: sessionId,
                pendingReaderReloadRevision: write.pendingReaderReloadRevision,
                pendingDocumentExportAvailable: true,
            }),
        }, window.location.origin);
    });

    test('large reader payload stays out of extension storage', async () => {
        const hugeText = 'A'.repeat(1_200_000);
        const sections = [{
            href: 'big.xhtml', url: 'big.xhtml', index: 0,
            load: jest.fn(async () => new DOMParser().parseFromString(
                '<html><body><p>' + hugeText + '</p></body></html>',
                'text/html')),
            unload: jest.fn(),
        }];
        const book = createBookFromSections(
            sections, [{ label: 'Big', href: 'big.xhtml' }]);
        books.push(book);
        selectFile('big.epub').succeed();
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        const write = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .find(value => value.pendingTitle === 'Big');
        expect(write.pendingContent).toBeUndefined();
        // The previous chapter's copy must not stay beside the new title.
        expect(browser.storage.local.remove).toHaveBeenCalledWith('pendingContent');
        expect(browser.storage.local.set.mock.calls.every(([value]) =>
            JSON.stringify(value).length < hugeText.length)).toBe(true);
        const frame = document.getElementById('playerFrame');
        const post = frame.contentWindow.postMessage;
        const [message, origin] = post.mock.calls.at(-1);
        expect(message.snapshot.pendingContent[0].content).toBe(hugeText);
        expect(origin).toBe(window.location.origin);

        // The same snapshot is replayed if the player loaded after the first post.
        post.mockClear();
        frame.dispatchEvent(new Event('load'));
        expect(post).toHaveBeenCalledWith(message, origin);
    });

    test('ACK and document export require this reader session id', async () => {
        const book = createMockBook('Book A');
        books.push(book);
        selectFile('session.epub').succeed();
        await expectLoaded('Book A');
        const revision = latestPlayerReloadRevision();
        const sessionId = latestReaderSessionId();
        expect(typeof sessionId).toBe('string');

        // Foreign session ACK must not mark the chapter ready.
        const frame = document.getElementById('playerFrame');
        window.dispatchEvent(new MessageEvent('message', {
            data: {
                type: 'KOKORO_READER_RELOAD_READY',
                revision,
                readerSessionId: 'other-tab-session',
            },
            source: frame.contentWindow,
        }));
        const { responses } = installDocumentExportListener();
        await requestDocumentExport('foreign-ack', revision, responses, {
            ticks: 10,
            readerSessionId: sessionId,
        });
        expect(responses[0]).toEqual(expect.objectContaining({
            ok: false,
            error: expect.stringMatching(/out of date|reload/i),
        }));

        acknowledgeCurrentChapter();
        responses.length = 0;
        await requestDocumentExport('foreign-export', revision, responses, {
            ticks: 10,
            readerSessionId: 'other-tab-session',
        });
        expect(responses[0]).toEqual(expect.objectContaining({
            ok: false,
            error: expect.stringMatching(/different reader/i),
        }));
    });

    test('chapter extraction ignores nested script text in paragraph content', async () => {
        const sections = [{
            href: 'c1.xhtml', url: 'c1.xhtml', index: 0,
            load: jest.fn(async () => new DOMParser().parseFromString(
                '<html><body><p>Hello.<script>UNSPOKEN_CODE</script> World.</p></body></html>',
                'text/html')),
            unload: jest.fn(),
        }];
        const book = createBookFromSections(
            sections, [{ label: 'One', href: 'c1.xhtml' }]);
        books.push(book);
        selectFile('script-filter.epub').succeed();
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        const write = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .find(value => value.pendingTitle === 'One');
        expect(write.pendingContent[0].content).toBe('Hello. World.');
    });

    test('chapter extraction preserves visible CDATA text in EPUB blocks', async () => {
        const sections = [{
            href: 'c1.xhtml', url: 'c1.xhtml', index: 0,
            load: jest.fn(async () => new DOMParser().parseFromString(
                '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Before <![CDATA[important words]]> after.</p></body></html>',
                'application/xhtml+xml')),
            unload: jest.fn(),
        }];
        const book = createBookFromSections(
            sections, [{ label: 'One', href: 'c1.xhtml' }]);
        books.push(book);
        selectFile('cdata.epub').succeed();
        for (let n = 0; n < 40 && messages.length === 0; n++) await tick();
        const write = browser.storage.local.set.mock.calls
            .map(([value]) => value)
            .find(value => value.pendingTitle === 'One');
        expect(write.pendingContent[0].content).toBe('Before important words after.');
    });
});
