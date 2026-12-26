// The reading list (#201): text copies of web articles, kept in this browser.
// Classic script for the background, ES import for the reader, CommonJS for Jest.
(function () {
    'use strict';

    const LIST_KEY = 'readLaterList';
    const TEXT_KEY_PREFIX = 'readLaterText:';
    const SETTINGS_KEY = 'readLaterSettings';
    const DEFAULT_SETTINGS = Object.freeze({ continueToNext: false, onFailure: 'stop' });

    const MAX_ARTICLES = 50;
    const MAX_ARTICLE_CHARACTERS = 500_000;
    /** At most 6 MB in any script, of the 10 MB that Chrome allows an extension. */
    const MAX_TOTAL_CHARACTERS = 2_000_000;
    /** The same rate as the limit for pasted text: 200,000 in three and a half hours. */
    const CHARACTERS_PER_MINUTE = 950;

    /** Images and tables would load from the website later, so they are not kept. */
    const KEPT_BLOCK = /^(?:text|h[1-6]|list-item|code)$/;
    const KEPT_FIELDS = ['type', 'content', 'role', 'depth', 'listType', 'number', 'isContinued', 'isQuote'];

    const textKey = (id) => TEXT_KEY_PREFIX + id;
    /** Where the reader keeps the position in this article (reader-progress.js). */
    const positionKey = (id) => 'readerProgress:sha256:' + id;

    /** Background and reader tabs change the list, so one change at a time. */
    function exclusively(task) {
        const locks = globalThis.navigator?.locks;
        return locks?.request ? locks.request('kokoro-read-later', () => task()) : task();
    }

    async function readList(storage) {
        const stored = await storage.get({ [LIST_KEY]: [] });
        return Array.isArray(stored?.[LIST_KEY]) ? stored[LIST_KEY] : [];
    }

    async function readBlocks(storage, id) {
        const stored = await storage.get({ [textKey(id)]: null });
        return stored?.[textKey(id)] || null;
    }

    async function readSettings(storage) {
        const stored = await storage.get({ [SETTINGS_KEY]: {} });
        return { ...DEFAULT_SETTINGS, ...stored?.[SETTINGS_KEY] };
    }

    function textBlocks({ content, text }) {
        const blocks = Array.isArray(content) && content.length
            ? content : [{ type: 'text', content: text }];
        return blocks
            .filter((block) => KEPT_BLOCK.test(block?.type) && String(block.content || '').trim())
            .map((block) => Object.fromEntries(KEPT_FIELDS
                .filter((field) => block[field] !== undefined)
                .map((field) => [field, block[field]])));
    }

    async function contentId(blocks) {
        const bytes = new TextEncoder().encode(JSON.stringify(blocks));
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'))
            .join('');
    }

    const isUnfinished = (item) => item.status !== 'done';

    /** Remove finished articles, oldest first, until the list fits. Never others. */
    function makeRoom(list) {
        const kept = [...list];
        const isTooBig = () => kept.length > MAX_ARTICLES ||
            kept.reduce((sum, item) => sum + item.characters, 0) > MAX_TOTAL_CHARACTERS;
        while (isTooBig()) {
            const [oldest] = kept.filter((item) => !isUnfinished(item))
                .sort((a, b) => a.finishedAt - b.finishedAt);
            if (!oldest) {
                throw new Error('Your reading list is full. Remove an article first.');
            }
            kept.splice(kept.indexOf(oldest), 1);
        }
        return kept;
    }

    /**
     * Keep a copy of an article. The same page or text is not listed twice: a new
     * copy takes the place of an unfinished one.
     * @param {'queued'|'saved'} status
     */
    async function addArticle(storage, { title, url, content, text }, status) {
        const blocks = textBlocks({ content, text });
        const characters = blocks.reduce((sum, block) => sum + block.content.length, 0);
        if (!characters) throw new Error('This page has no article text.');
        if (characters > MAX_ARTICLE_CHARACTERS) {
            throw new Error('This article is too long for the reading list.');
        }
        const id = await contentId(blocks);
        return exclusively(async () => {
            const list = await readList(storage);
            const isSame = (item) => item.id === id ||
                (Boolean(url) && item.url === url && isUnfinished(item));
            const place = list.findIndex((item) => isSame(item) && isUnfinished(item));
            const others = list.filter((item) => !isSame(item));
            const at = place === -1 ? others.length
                : list.slice(0, place).filter((item) => !isSame(item)).length;
            const item = {
                id, title: String(title || url || 'Article').slice(0, 300), url: url || '',
                addedAt: Date.now(), characters, status,
            };
            const kept = makeRoom([...others.slice(0, at), item, ...others.slice(at)]);
            await storage.set({ [LIST_KEY]: kept, [textKey(id)]: blocks });
            await removeStored(storage, list, kept);
            return { item, replaced: place !== -1 };
        });
    }

    /** Texts and positions of the articles that are not in the list any more. */
    async function removeStored(storage, before, after) {
        const kept = new Set(after.map((item) => item.id));
        const keys = before.filter((item) => !kept.has(item.id))
            .flatMap((item) => [textKey(item.id), positionKey(item.id)]);
        if (keys.length) await storage.remove(keys);
    }

    /** Apply a change to the latest stored list. What is stored for removed articles goes too. */
    function changeList(storage, change) {
        return exclusively(async () => {
            const before = await readList(storage);
            const after = change(before);
            await storage.set({ [LIST_KEY]: after });
            await removeStored(storage, before, after);
            return after;
        });
    }

    function setStatus(storage, id, status) {
        return changeList(storage, (list) => list.map((item) => {
            if (item.id !== id) return item;
            const { finishedAt: _, ...rest } = item;
            return { ...rest, status, ...(status === 'done' ? { finishedAt: Date.now() } : {}) };
        }));
    }

    function moveArticle(storage, id, step) {
        return changeList(storage, (list) => {
            const from = list.findIndex((item) => item.id === id);
            const to = from + step;
            if (from === -1 || to < 0 || to >= list.length) return list;
            const moved = [...list];
            moved.splice(to, 0, ...moved.splice(from, 1));
            return moved;
        });
    }

    /** The next one in the queue. `lastIndex`: where a removed article was. */
    function nextQueued(list, id, lastIndex = 0) {
        const index = list.findIndex((item) => item.id === id);
        return list.slice(index === -1 ? lastIndex : index + 1)
            .find((item) => item.status === 'queued') || null;
    }

    const api = Object.freeze({
        LIST_KEY, SETTINGS_KEY, MAX_ARTICLES, MAX_ARTICLE_CHARACTERS, MAX_TOTAL_CHARACTERS,
        readList, readBlocks, readSettings, addArticle, changeList, setStatus, moveArticle,
        nextQueued,
        minutes: (characters) => Math.max(1, Math.round(characters / CHARACTERS_PER_MINUTE)),
    });

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    globalThis.KokoroReadLater = api;
})();
