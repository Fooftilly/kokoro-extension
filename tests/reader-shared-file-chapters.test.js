/** @jest-environment jsdom */
/** Real reader over an EPUB file that holds several chapters. */
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { TextDecoder } from 'node:util';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
window.TextDecoder = TextDecoder; // jsdom has none

const html = fs.readFileSync(path.join(__dirname, '../reader.html'), 'utf8');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const BODY = '<h1 id="s1">One</h1><p>First text.</p>' +
    '<h1 id="s2">Two</h1><p>Second text.</p><p>More second text.</p>' +
    '<h1 id="s3">Three</h1><p>Third text.</p>';

describe('chapters that share one EPUB file', () => {
    let store;
    let sync;
    let body;
    let snapshots;
    let listeners = [];

    beforeEach(() => {
        store = {};
        sync = { ttsBackend: 'mediapipe', autoplayReader: false };
        body = BODY;
    });

    afterEach(closeReader);

    function closeReader() {
        for (const args of listeners) window.removeEventListener(...args);
        listeners = [];
    }

    async function openBook({ scan = false, toc, firstSpokenBlock = 0 }) {
        closeReader();
        jest.resetModules();
        document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)[1];
        document.body.querySelectorAll('script').forEach(script => script.remove());
        Element.prototype.scrollIntoView = jest.fn();
        document.getElementById('scanDocumentHeadings').checked = scan;
        global.browser = {
            tabs: { getCurrent: jest.fn(async () => ({ id: 55 })) },
            runtime: { onMessage: { addListener: jest.fn() } },
            storage: {
                local: {
                    get: jest.fn(async () => JSON.parse(JSON.stringify(store))),
                    set: jest.fn(async values => { Object.assign(store, values); }),
                    remove: jest.fn(async keys => {
                        for (const key of [keys].flat()) delete store[key];
                    }),
                },
                sync: { get: jest.fn(async () => sync) },
            },
        };
        const section = {
            href: 'book.xhtml', url: 'book.xhtml', index: 0,
            load: async () => new DOMParser().parseFromString(body, 'text/html'),
            unload: jest.fn(),
        };
        const book = {
            ready: Promise.resolve(),
            navigation: { toc },
            spine: { length: 1, get: key => (key === 0 || key === 'book.xhtml' ? section : null) },
            load: jest.fn(),
            archive: { createUrl: jest.fn(async name => name) },
            destroy: jest.fn(),
        };
        book.open = async () => book;
        global.ePub = jest.fn(() => book);
        snapshots = [];
        const frame = document.getElementById('playerFrame');
        Object.defineProperty(frame, 'contentWindow', { value: {
            postMessage: message => {
                if (message?.type === 'KOKORO_READER_RELOAD') snapshots.push(message.snapshot);
            },
        } });
        const add = window.addEventListener;
        window.addEventListener = function (...args) {
            listeners.push(args);
            return add.apply(this, args);
        };
        try {
            require('../reader.js');
        } finally {
            window.addEventListener = add;
        }
        const input = document.getElementById('fileInput');
        Object.defineProperty(input, 'files', { configurable: true, value: [
            new File(['same book bytes'], 'book.epub', { type: 'application/epub+zip' })] });
        input.dispatchEvent(new Event('change'));
        for (let i = 0; i < 50 && !snapshots.length; i++) await wait(10);
        if (!snapshots.length) {
            throw new Error('No chapter: ' + document.getElementById('errorMsg').textContent +
                document.getElementById('chapterError').textContent);
        }
        acknowledge(firstSpokenBlock);
    }

    function fromPlayer(data) {
        window.dispatchEvent(new MessageEvent('message', {
            data, origin: window.location.origin,
            source: document.getElementById('playerFrame').contentWindow,
        }));
    }

    /** What the real player posts once a chapter is rendered. */
    function acknowledge(firstSpokenBlock) {
        const snapshot = snapshots.at(-1);
        const revision = snapshot.pendingReaderReloadRevision;
        fromPlayer({
            type: 'KOKORO_READER_RELOAD_READY', revision,
            readerSessionId: snapshot.pendingReaderSessionId,
        });
        fromPlayer({
            type: 'KOKORO_READING_PROGRESS', revision,
            blockIndex: Math.max(firstSpokenBlock, snapshot.pendingStartIndex),
        });
    }

    async function readBlock(blockIndex) {
        fromPlayer({
            type: 'KOKORO_READING_PROGRESS', blockIndex,
            revision: snapshots.at(-1).pendingReaderReloadRevision,
        });
        await wait(450);
    }

    const progress = () => Object.entries(store)
        .filter(([key]) => key.startsWith('readerProgress:')).map(([, value]) => value);
    const banner = () => document.getElementById('resumeBanner');
    const fileToc = [{ href: 'book.xhtml', label: 'Whole file' }];
    const anchorToc = ['One', 'Two', 'Three'].map((label, i) => (
        { href: 'book.xhtml#s' + (i + 1), label }));

    test('an EPUB note link keeps its meaning without epub:type (#203)', async () => {
        body = '<p>A claim<a epub:type="noteref" href="b.xhtml#n1">1</a> stands.</p>' +
            '<p>See <a href="b.xhtml#n3">3</a> apples.</p>';
        await openBook({ toc: fileToc });
        const [claim, apples] = snapshots[0].pendingContent;
        expect(claim.html).toContain('role="doc-noteref"');
        expect(apples.html).not.toContain('role=');
    });

    test('text that a skip rule could leave out is not joined to its neighbours (#203)', async () => {
        body = '<p>An ordinary sentence.</p><p>https://example.com/page</p><p>and it goes on</p>' +
            '<p>in here.</p><aside epub:type="footnote"><p>a note</p></aside>';
        await openBook({ toc: fileToc });
        expect(snapshots[0].pendingContent.map(({ content, role }) => [content, role || null]))
            .toEqual([
                ['An ordinary sentence.', null], ['https://example.com/page', null],
                ['and it goes on in here.', null], ['a note', 'footnote'],
            ]);
    });

    test.each([
        ['normal', false, 7], ['continuous', true, 5],
    ])('%s mode publishes where the next chapters start (#267)', async (_, continuous, blocks) => {
        sync.continuousReader = continuous;
        await openBook({ toc: anchorToc });
        document.querySelector('[data-href="book.xhtml#s2"]').click();
        for (let i = 0; i < 50 && snapshots.length < 2; i++) await wait(10);
        const snapshot = snapshots.at(-1);
        expect(snapshot.pendingStartIndex).toBe(2);
        expect(snapshot.pendingContent).toHaveLength(blocks);
        expect(snapshot.pendingChapterStarts).toEqual(continuous ? [2] : [2, 5]);
    });

    test('tells the player when another document replaces this one (#204)', async () => {
        await openBook({ toc: anchorToc });
        const generation = snapshots[0].pendingDocumentGeneration;
        expect(generation).toEqual(expect.any(Number));
        document.querySelector('[data-href="book.xhtml#s2"]').click();
        for (let i = 0; i < 50 && snapshots.length < 2; i++) await wait(10);
        expect(snapshots[1].pendingDocumentGeneration).toBe(generation);

        document.getElementById('openAnotherDocument').click();
        const input = document.getElementById('fileInput');
        Object.defineProperty(input, 'files', { configurable: true, value: [
            new File(['Another text.'], 'other.txt', { type: 'text/plain' })] });
        input.dispatchEvent(new Event('change'));
        for (let i = 0; i < 50 && snapshots.length < 3; i++) await wait(10);
        expect(snapshots[2].pendingTitle).toBe('other.txt');
        expect(snapshots[2].pendingDocumentGeneration).not.toBe(generation);
    });

    test.each([
        ['the scanned headings', true, false], ['the publisher list', false, true],
    ])('a position saved under %s is offered under the other list (#261)', async (_, first, second) => {
        await openBook({ toc: fileToc, scan: first });
        await readBlock(3);
        expect(progress()).toEqual([expect.objectContaining({ blockIndex: 3 })]);

        await openBook({ toc: fileToc, scan: second });
        expect(banner().hidden).toBe(false);
        expect(document.getElementById('resumeBannerText').textContent)
            .toContain(second ? '"Two" (block 4)' : '"Whole file" (block 4)');
        document.getElementById('resumeReading').click();
        for (let i = 0; i < 50 && snapshots.length < 2; i++) await wait(10);
        expect(snapshots.at(-1).pendingStartIndex).toBe(3);
        expect(document.querySelector('.playable-chapter.active').dataset.href)
            .toBe(second ? 'book.xhtml#s2' : 'book.xhtml');
    });

    test.each([0, 2])('an unmatched position is kept while the book opens at block %i (#261)', async firstSpokenBlock => {
        await openBook({ toc: fileToc });
        await readBlock(3);
        const [saved] = progress();

        body = BODY.replace('First text', 'Changed text');
        await openBook({ toc: fileToc, firstSpokenBlock });
        await wait(450);
        expect(banner().hidden).toBe(true);
        expect(progress()).toEqual([saved]);

        await readBlock(1);
        expect(progress()).toEqual([expect.objectContaining({ blockIndex: 1 })]);
    });
});
