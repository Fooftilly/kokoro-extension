/** @jest-environment jsdom */
/** The reading list in the real reader page (#201). */
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { TextEncoder, TextDecoder } from 'node:util';

const html = fs.readFileSync(path.join(__dirname, '../reader.html'), 'utf8');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const byId = (id) => document.getElementById(id);

describe('reading list in the reader (#201)', () => {
    let store;
    let ids;
    let messages;
    let listeners;

    const snapshots = () => messages.filter(({ type }) => type === 'KOKORO_READER_RELOAD')
        .map(({ snapshot }) => snapshot);
    const titles = () => snapshots().map((snapshot) => snapshot.pendingTitle);
    const statuses = () => store.readLaterList.map(({ title, status }) => title + ':' + status);
    const sidebar = () => [...document.querySelectorAll('.chapter-label')].map((el) => el.textContent);
    const row = (title) => [...document.querySelectorAll('#readLaterList li')]
        .find((li) => li.querySelector('.read-later-title').textContent === title);
    const press = (title, action) => {
        row(title).querySelector(`[data-action="${action}"]`).click();
        return wait(30);
    };
    const choose = (id, change) => {
        change(byId(id));
        byId(id).dispatchEvent(new Event('change'));
        return wait(10);
    };

    function fromPlayer(data) {
        window.dispatchEvent(new MessageEvent('message', {
            data, origin: window.location.origin, source: byId('playerFrame').contentWindow,
        }));
        return wait(40);
    }
    /** What the player posts for the last chapter that it received. */
    function player(type, more, snapshot = snapshots().at(-1)) {
        return fromPlayer({
            type, revision: snapshot.pendingReaderReloadRevision,
            readerSessionId: snapshot.pendingReaderSessionId, ...more,
        });
    }
    const ready = () => player('KOKORO_READER_RELOAD_READY');
    const end = () => player('KOKORO_READER_CHAPTER_ENDED');

    beforeEach(async () => {
        jest.resetModules();
        Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
        Object.assign(window, { TextEncoder, TextDecoder });
        store = {};
        messages = [];
        listeners = [];
        const changeListeners = [];
        const changed = (before) => {
            const changes = Object.fromEntries(Object.keys({ ...before, ...store })
                .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(store[key]))
                .map((key) => [key, { oldValue: before[key], newValue: store[key] }]));
            for (const listener of changeListeners) listener(changes, 'local');
        };
        document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)[1];
        document.body.querySelectorAll('script').forEach((script) => script.remove());
        global.browser = {
            tabs: { getCurrent: jest.fn(async () => ({ id: 55 })) },
            runtime: { onMessage: { addListener: jest.fn() } },
            storage: {
                onChanged: { addListener: (listener) => changeListeners.push(listener) },
                local: {
                    get: jest.fn(async () => JSON.parse(JSON.stringify(store))),
                    set: jest.fn(async (values) => {
                        const before = { ...store };
                        Object.assign(store, JSON.parse(JSON.stringify(values)));
                        changed(before);
                    }),
                    remove: jest.fn(async (keys) => {
                        const before = { ...store };
                        for (const key of [keys].flat()) delete store[key];
                        changed(before);
                    }),
                },
                sync: { get: jest.fn(async () => ({ ttsBackend: 'mediapipe', autoplayReader: false })) },
            },
        };
        Object.defineProperty(byId('playerFrame'), 'contentWindow', { value: {
            postMessage: (message) => messages.push(message),
        } });
        const ReadLater = require('../read-later.js');
        ids = {};
        for (const title of ['A', 'B', 'C']) {
            const { item } = await ReadLater.addArticle(browser.storage.local, {
                title, url: `https://${title}.test/`,
                content: ['one', 'two', 'three'].map((n) => ({ type: 'text', content: `<${title}> ${n}.` })),
            }, 'queued');
            ids[title] = item.id;
        }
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
        await wait(20);
    });

    afterEach(() => {
        for (const args of listeners) window.removeEventListener(...args);
    });

    test('plays the queue in order, only if that is chosen', async () => {
        await press('A', 'Play');
        await ready();
        const [snapshot] = snapshots();
        expect(snapshot).toMatchObject({
            pendingTitle: 'A', pendingAutoplay: true, pendingTtsBackend: 'mediapipe', pendingApiUrl: null,
        });
        expect(snapshot.pendingContent[0]).toMatchObject({ content: '<A> one.', html: '&lt;A&gt; one.' });
        expect(store.pendingContent).toBeUndefined();
        expect(sidebar()).toEqual(['A', 'B', 'C']);
        await end();
        expect(titles()).toEqual(['A']);
        expect(messages.at(-1).type).toBe('KOKORO_READER_LAST_CHAPTER');
        expect(statuses()).toEqual(['A:done', 'B:queued', 'C:queued']);

        await choose('readLaterContinue', (box) => { box.checked = true; });
        byId('readLaterPlay').click();
        await wait(30);
        await ready();
        await end();
        await end(); // B again, from before C is ready
        await ready();
        expect(titles()).toEqual(['A', 'B', 'C']);
        await end();
        expect(titles()).toEqual(['A', 'B', 'C']);
        expect(statuses()).toEqual(['A:done', 'B:done', 'C:done']);
    });

    test('changes to the list while it plays decide what comes next', async () => {
        await choose('readLaterContinue', (box) => { box.checked = true; });
        await press('A', 'Play');
        await ready();
        await press('C', 'Up');
        expect(sidebar()).toEqual(['A', 'C', 'B']);
        expect(document.querySelector('.playable-chapter.active').textContent).toBe('A');
        await press('A', 'Remove');
        expect(sidebar()).toEqual(['A', 'C', 'B']); // still playing
        expect(store['readLaterText:' + ids.A]).toBeUndefined();
        await end();
        await ready();
        await press('B', 'Save for later');
        await end();
        expect(titles()).toEqual(['A', 'C']);
        expect(statuses()).toEqual(['C:done', 'B:saved']);
    });

    test('goes on while the list is open, and Cancel does not go on again', async () => {
        await choose('readLaterContinue', (box) => { box.checked = true; });
        await press('A', 'Play');
        await ready();
        byId('openAnotherDocument').click();
        await end();
        await ready();
        expect(titles()).toEqual(['A', 'B']);
        expect(statuses()).toEqual(['A:done', 'B:queued', 'C:queued']);
        expect(byId('filePickerOverlay').style.display).toBe('flex');
        byId('cancelDocumentPicker').click();
        await wait(40);
        expect(titles()).toEqual(['A', 'B']);
    });

    test('keeps its place when the current article and earlier ones are removed', async () => {
        await choose('readLaterContinue', (box) => { box.checked = true; });
        await press('A', 'Play');
        await ready();
        await end();
        await ready();
        await press('B', 'Remove');
        await press('A', 'Remove');
        expect(sidebar()).toEqual(['B', 'C']);
        await end();
        expect(titles()).toEqual(['A', 'B', 'C']);
    });

    test('Next skips an article, which stays in the queue; its late end changes nothing', async () => {
        await choose('readLaterContinue', (box) => { box.checked = true; });
        await press('A', 'Play');
        await ready();
        byId('nextChapter').click();
        await player('KOKORO_READER_CHAPTER_ENDED', {}, snapshots()[0]);
        await ready();
        await player('KOKORO_READER_CHAPTER_ENDED', {}, snapshots()[0]);
        expect(titles()).toEqual(['A', 'B']);
        expect(statuses()).toEqual(['A:queued', 'B:queued', 'C:queued']);
    });

    test.each([['stop', ['A']], ['skip', ['A', 'B']]])(
        'when an article fails: %s', async (choice, expected) => {
            await choose('readLaterOnFailure', (select) => { select.value = choice; });
            await press('A', 'Play');
            await ready();
            await player('KOKORO_READER_PLAYBACK_FAILED');
            expect(titles()).toEqual(expected);
            expect(statuses()).toEqual(['A:failed', 'B:queued', 'C:queued']);
        });

    test('a missing text is reported, and three failures in a row stop the queue', async () => {
        await choose('readLaterOnFailure', (select) => { select.value = 'skip'; });
        for (const title of ['A', 'B', 'C']) delete store['readLaterText:' + ids[title]];
        await press('A', 'Play');
        await wait(100);
        expect(snapshots()).toEqual([]);
        expect(byId('chapterError').textContent).toMatch(/Cannot read "C"/);
        expect(statuses()).toEqual(['A:failed', 'B:failed', 'C:failed']);
    });

    test('an article continues where it stopped, and starts again once finished', async () => {
        await press('B', 'Play');
        await ready();
        await player('KOKORO_READING_PROGRESS', { blockIndex: 2, sentenceIndex: 1 });
        await wait(450);
        await press('A', 'Play');
        await ready();
        await press('B', 'Play');
        await ready();
        expect(snapshots().at(-1)).toMatchObject({ pendingStartIndex: 2, pendingStartSentence: 1 });
        await end();
        expect(Object.keys(store).filter((key) => key.includes(ids.B) && key.startsWith('readerProgress')))
            .toEqual([]);
        await press('B', 'Play');
        expect(snapshots().at(-1)).toMatchObject({ pendingStartIndex: 0, pendingStartSentence: 0 });
    });

    test('a removed article leaves no position behind, also while it plays', async () => {
        const positions = () => Object.keys(store).filter((key) => key.startsWith('readerProgress'));
        await press('A', 'Play');
        await ready();
        await player('KOKORO_READING_PROGRESS', { blockIndex: 1 });
        await wait(450);
        expect(positions()).toHaveLength(1);
        await press('A', 'Remove');
        await player('KOKORO_READING_PROGRESS', { blockIndex: 2 });
        await wait(450);
        expect(positions()).toEqual([]);
    });

    test('Remove all asks first', async () => {
        window.confirm = jest.fn(() => false);
        byId('readLaterClear').click();
        await wait(20);
        expect(store.readLaterList).toHaveLength(3);
        window.confirm.mockReturnValue(true);
        byId('readLaterClear').click();
        await wait(20);
        expect(Object.keys(store).filter((key) => key.startsWith('readLaterText:'))).toEqual([]);
        expect(byId('readLaterEmpty').hidden).toBe(false);
    });
});
