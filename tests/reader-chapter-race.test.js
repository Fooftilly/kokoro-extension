/** @jest-environment jsdom */
import { webcrypto } from 'crypto';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}
const nextTurn = () => new Promise(resolve => setTimeout(resolve, 0));

function readerDOM() {
    document.body.innerHTML = `
        <div id="filePickerOverlay"></div>
        <div id="dropZone"></div>
        <input type="file" id="fileInput">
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
        <div id="errorMsg"></div>
        <div id="chapterError" role="alert" hidden></div>
        <div id="loadingStatus"></div>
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

function sectionDocument(text) {
    const doc = new DOMParser().parseFromString('<p>' + text + '</p>', 'text/html');
    return doc;
}

describe('EPUB chapter loading and storage ordering', () => {
    let chapterA;
    let chapterB;
    let removePending;
    let messages;
    let settings;

    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        readerDOM();
        // Preserve this suite's scan-before-extraction ordering, while the
        // normal reader defaults to the publisher-provided TOC.
        document.getElementById('scanDocumentHeadings').checked = true;
        chapterA = deferred();
        chapterB = deferred();
        removePending = deferred();
        messages = [];
        settings = {
            ttsBackend: 'mediapipe',
            mediaPipeVariant: 'cpu',
            localVoice: 'af_heart',
            autoplayReader: false,
        };
        global.browser = {
            tabs: { getCurrent: jest.fn(async () => ({ id: 55 })) },
            runtime: { onMessage: { addListener: jest.fn() } },
            storage: {
                local: {
                    get: jest.fn(async (defaults = {}) => (
                        typeof defaults === 'object' && defaults ? { ...defaults } : {}
                    )),
                    remove: jest.fn(() => removePending.promise),
                    set: jest.fn(async () => {}),
                },
                sync: { get: jest.fn(async () => settings) },
            },
        };
        const makeSection = (href, index, controlled) => {
            let calls = 0;
            return {
                href, index, url: href,
                load: jest.fn(() => {
                    calls += 1;
                    // The first call belongs to the TOC scan, later ones to a
                    // genuine user chapter selection.
                    return calls === 1
                        ? Promise.resolve({ querySelectorAll: () => [] })
                        : controlled.promise;
                }),
            };
        };
        const sections = [
            makeSection('a.xhtml', 0, chapterA),
            makeSection('b.xhtml', 1, chapterB),
        ];
        const mockBook = {
            ready: Promise.resolve(),
            navigation: { toc: [
                { href: 'a.xhtml', label: 'Chapter A' },
                { href: 'b.xhtml', label: 'Chapter B' },
            ] },
            spine: {
                length: 2,
                get: jest.fn(index => typeof index === 'number'
                    ? sections[index] : sections.find(s => s.href === index)),
            },
            load: jest.fn(),
            archive: { createUrl: jest.fn(async name => name) },
        };
        mockBook.open = jest.fn(async () => mockBook);
        global.ePub = jest.fn(() => mockBook);
        global.FileReader = class {
            readAsArrayBuffer() {
                this.result = new ArrayBuffer(1);
                void Promise.resolve().then(() => this.onload({ target: this }));
            }
        };
        const frame = document.getElementById('playerFrame');
        frame.contentWindow.postMessage = jest.fn(value => messages.push(value?.type === 'KOKORO_READER_RELOAD' ? value.type : value));
        require('../reader.js');
    });

    async function openBook() {
        const input = document.getElementById('fileInput');
        Object.defineProperty(input, 'files', {
            configurable: true,
            value: [{ name: 'test.epub', type: 'application/epub+zip' }],
        });
        input.dispatchEvent(new Event('change'));
        for (let i = 0; i < 20; i++) {
            if (document.querySelectorAll('.chapter-item').length === 2) return;
            await nextTurn();
        }
        throw new Error('EPUB chapter list did not appear');
    }

    test.each(['mediapipe', 'onnx'])(
        'reader never stores a FastAPI URL while %s is selected', async backend => {
            settings.ttsBackend = backend;
            settings.apiUrl = 'http://private-server.example/v1/';
            removePending.resolve();
            await openBook();
            chapterA.resolve(sectionDocument('Private chapter text.'));
            for (let n = 0; n < 20 && browser.storage.local.set.mock.calls.length === 0; n++) {
                await nextTurn();
            }
            expect(browser.storage.local.set).toHaveBeenCalledWith(expect.objectContaining({
                pendingTtsBackend: backend,
                pendingApiUrl: null,
            }));
        }
    );

    test('legacy reader mode still supplies the configured FastAPI URL', async () => {
        delete settings.ttsBackend;
        settings.apiUrl = 'http://private-server.example/v1';
        removePending.resolve();
        await openBook();
        chapterA.resolve(sectionDocument('Legacy chapter text.'));
        for (let n = 0; n < 20 && browser.storage.local.set.mock.calls.length === 0; n++) {
            await nextTurn();
        }
        expect(browser.storage.local.set).toHaveBeenCalledWith(expect.objectContaining({
            pendingTtsBackend: 'fastapi',
            pendingApiUrl: 'http://private-server.example/v1/',
        }));
    });

    test('a slower old chapter cannot replace a newer selected chapter', async () => {
        removePending.resolve();
        await openBook();
        document.querySelector('[data-href="b.xhtml"]').click();
        chapterB.resolve(sectionDocument('The newer chapter B.'));
        await nextTurn();
        await nextTurn();

        expect(browser.storage.local.set).toHaveBeenCalledTimes(1);
        expect(browser.storage.local.set.mock.calls[0][0])
            .toEqual(expect.objectContaining({ pendingTitle: 'Chapter B' }));
        expect(messages).toEqual(['KOKORO_READER_RELOAD']);

        chapterA.resolve(sectionDocument('The older chapter A.'));
        await nextTurn();
        await nextTurn();

        expect(browser.storage.local.set).toHaveBeenCalledTimes(1);
        expect(messages).toEqual(['KOKORO_READER_RELOAD']);
    });

    test('the initial stale-data cleanup completes before first chapter storage write', async () => {
        await openBook();
        chapterA.resolve(sectionDocument('A fresh first chapter.'));
        await nextTurn();
        await nextTurn();

        expect(browser.storage.local.remove).toHaveBeenCalledWith([
            'pendingText', 'pendingContent', 'pendingVoice', 'pendingTitle',
        ]);
        expect(browser.storage.local.set).not.toHaveBeenCalled();
        expect(messages).toEqual([]);

        removePending.resolve();
        await nextTurn();
        await nextTurn();

        expect(browser.storage.local.set).toHaveBeenCalledWith(
            expect.objectContaining({ pendingTitle: 'Chapter A' }));
        expect(messages).toEqual(['KOKORO_READER_RELOAD']);
    });

    test('pending earlier write cannot overwrite the next chapter after it completes', async () => {
        removePending.resolve();
        const earlierWrite = deferred();
        browser.storage.local.set.mockImplementationOnce(() => earlierWrite.promise)
            .mockResolvedValue(undefined);
        await openBook();
        chapterA.resolve(sectionDocument('First chapter ready.'));
        for (let i = 0; i < 20 && browser.storage.local.set.mock.calls.length === 0; i++) {
            await nextTurn();
        }
        expect(browser.storage.local.set).toHaveBeenCalledTimes(1);
        document.querySelector('[data-href="b.xhtml"]').click();
        chapterB.resolve(sectionDocument('New chapter ready.'));
        await nextTurn();
        expect(browser.storage.local.set).toHaveBeenCalledTimes(1);
        expect(messages).toEqual([]);

        earlierWrite.resolve();
        for (let i = 0; i < 20 && messages.length === 0; i++) {
            await nextTurn();
        }
        expect(browser.storage.local.set.mock.calls.map(([value]) => value.pendingTitle))
            .toEqual(['Chapter A', 'Chapter B']);
        expect(messages).toEqual(['KOKORO_READER_RELOAD']);
    });
});
