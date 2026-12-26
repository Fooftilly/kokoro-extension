import { webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';
import ReadLater from '../read-later.js';

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
globalThis.TextEncoder ??= TextEncoder;

describe('reading list storage (#201)', () => {
    let store;
    let storage;
    const list = () => store.readLaterList.map(({ title, status }) => title + ':' + status);
    const add = (title, { status = 'queued', url = 'https://a.test/' + title, text = title } = {}) => (
        ReadLater.addArticle(storage, { title, url, text }, status));

    beforeEach(() => {
        store = {};
        storage = {
            get: async (defaults) => JSON.parse(JSON.stringify({
                ...defaults, ...Object.fromEntries(Object.entries(store).filter(([k]) => k in defaults)),
            })),
            set: async (values) => { Object.assign(store, JSON.parse(JSON.stringify(values))); },
            remove: async (keys) => { for (const key of keys) delete store[key]; },
        };
    });

    test('a new copy of a page takes the place of an unfinished one', async () => {
        await add('A');
        await add('B');
        const [{ id }] = store.readLaterList;
        store['readerProgress:sha256:' + id] = {};
        const { replaced } = await add('A', { text: 'changed', status: 'saved' });
        expect(store['readerProgress:sha256:' + id]).toBeUndefined();
        expect(replaced).toBe(true);
        expect(list()).toEqual(['A:saved', 'B:queued']);
        expect(Object.keys(store).filter((key) => key.startsWith('readLaterText:'))).toHaveLength(2);
    });

    test('a finished article that is added again goes to the end', async () => {
        const { item } = await add('A');
        await add('B');
        await ReadLater.setStatus(storage, item.id, 'done');
        await add('A');
        expect(list()).toEqual(['B:queued', 'A:queued']);
        expect(store.readLaterList[1].finishedAt).toBeUndefined();
    });

    test('a full list drops only finished articles, oldest first', async () => {
        for (let i = 0; i < ReadLater.MAX_ARTICLES; i++) await add('n' + i);
        await expect(add('one more')).rejects.toThrow(/full/);
        const [first, second] = store.readLaterList;
        await ReadLater.setStatus(storage, second.id, 'done');
        await add('one more');
        expect(store.readLaterList).toHaveLength(ReadLater.MAX_ARTICLES);
        expect(store['readLaterText:' + second.id]).toBeUndefined();
        expect(store['readLaterText:' + first.id]).toBeDefined();
    });

    test('a list keeps its numbers (#404)', async () => {
        const content = [
            { type: 'list-item', content: 'Clean up', depth: 0, listType: 'ol', number: 4 },
            { type: 'list-item', content: 'Remove it.', depth: 0, listType: 'ol', isContinued: true },
        ];
        const { item } = await ReadLater.addArticle(storage, {
            title: 'A', url: 'https://a.test/', text: 'A', content: content.map(b => ({ ...b, html: '<b>x</b>' })) }, 'saved');
        expect(store['readLaterText:' + item.id]).toEqual(content);
    });

    test('empty and too long articles are refused', async () => {
        await expect(add('A', { text: '  ' })).rejects.toThrow(/no article text/);
        await expect(add('A', { text: 'a'.repeat(ReadLater.MAX_ARTICLE_CHARACTERS + 1) }))
            .rejects.toThrow(/too long/);
        expect(store).toEqual({});
    });

    test('moving, and what comes next in the queue', async () => {
        const { item: a } = await add('A');
        const { item: b } = await add('B', { status: 'saved' });
        const { item: c } = await add('C');
        await ReadLater.moveArticle(storage, a.id, -1);
        await ReadLater.moveArticle(storage, c.id, -1);
        expect(list()).toEqual(['A:queued', 'C:queued', 'B:saved']);
        const stored = store.readLaterList;
        expect(ReadLater.nextQueued(stored, a.id).id).toBe(c.id);
        expect(ReadLater.nextQueued(stored, c.id)).toBeNull();
        expect(ReadLater.nextQueued(stored, b.id)).toBeNull();
        expect(ReadLater.nextQueued(stored, 'removed', 1).id).toBe(c.id);
    });
});
