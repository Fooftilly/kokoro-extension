// Setup global mocks
global.browser = {
    runtime: {
        onInstalled: { addListener: jest.fn() },
        onMessage: { addListener: jest.fn() },
        onConnect: { addListener: jest.fn() },
        sendMessage: jest.fn(() => Promise.resolve()),
        getURL: jest.fn(path => `moz-extension://uuid/${path}`)
    },
    contextMenus: {
        create: jest.fn(),
        onClicked: { addListener: jest.fn() }
    },
    notifications: {
        create: jest.fn()
    },
    storage: {
        sync: {
            get: jest.fn(() => Promise.resolve({
                apiUrl: 'http://localhost:8880/v1/',
                voice: 'af_sarah',
                mode: 'stream'
            }))
        },
        local: {
            set: jest.fn(() => Promise.resolve()),
            get: jest.fn(async (defaults = {}) => ({ ...defaults })),
            remove: jest.fn(() => Promise.resolve()),
        }
    },
    tabs: {
        onReplaced: { addListener: jest.fn() },
        onRemoved: { addListener: jest.fn() },
        sendMessage: jest.fn(),
        query: jest.fn(),
        executeScript: jest.fn()
    },
    scripting: {
        executeScript: jest.fn()
    },
    commands: {
        onCommand: { addListener: jest.fn() }
    },
    action: {
        setIcon: jest.fn(),
        setTitle: jest.fn(() => Promise.resolve()),
    },
    alarms: {
        create: jest.fn(),
        clear: jest.fn(() => Promise.resolve(true)),
        onAlarm: { addListener: jest.fn() }
    }
};

global.browser.storage.onChanged = { addListener: jest.fn() };

// Cache Storage stub for background.js. Local readiness tests spy
// ModelDataStore.prototype.status (or use local-model-readiness.metadataStatus)
// instead of synthesizing integrity headers here.
function mockCacheMatch() {
    return {
        open: jest.fn(async () => ({
            match: jest.fn(async () => undefined),
        })),
    };
}

global.caches = mockCacheMatch();
if (typeof global.Response === 'undefined') {
    global.Response = class Response {};
}
if (typeof global.TransformStream === 'undefined') {
    global.TransformStream = class TransformStream {};
}

function mockSpeechStreamResponse(payload = 'audio') {
    const bytes = Uint8Array.from(
        Array.from(String(payload), (ch) => ch.charCodeAt(0) & 0xff));
    let read = false;
    return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/mpeg' },
        json: async () => ({ models: [] }),
        text: async () => 'ok',
        blob: async () => new Blob([payload], { type: 'audio/mpeg' }),
        body: {
            getReader() {
                return {
                    async read() {
                        if (read) return { done: true, value: undefined };
                        read = true;
                        return { done: false, value: bytes };
                    },
                };
            },
        },
    };
}

global.fetch = jest.fn(() => Promise.resolve(mockSpeechStreamResponse()));

global.FileReader = class {
    readAsDataURL() { this.onloadend(); }
    get result() { return 'data:audio/mpeg;base64,...'; }
};

/** What waits in memory for the players that the script has opened. */
let session;
const readings = () => Object.entries(session).filter(([key]) => key.startsWith('playerReading:'));
const reading = () => readings().at(-1)?.[1];

describe('background.js logic', () => {
    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        Object.defineProperty(globalThis, 'crypto', {
            value: require('node:crypto').webcrypto, configurable: true,
        });
        session = {};
        browser.storage.session = {
            get: jest.fn(async key => (key === null ? { ...session } : { [key]: session[key] })),
            set: jest.fn(async items => { Object.assign(session, items); }),
            remove: jest.fn(async keys => {
                for (const key of [keys].flat()) delete session[key];
            }),
        };
        // Set default mocks for sync get since it's used in every handleTtsAction
        browser.storage.sync.get.mockResolvedValue({
            apiUrl: 'http://localhost:8880/v1/',
            voice: 'af_sarah',
            mode: 'stream',
            normalizationOptions: {}
        });
        fetch.mockResolvedValue(mockSpeechStreamResponse());
        // Load the script fresh for each test
        require('../background.js');
    });

    test('Should register context menus on install', async () => {
        const listener = browser.runtime.onInstalled.addListener.mock.calls[0][0];
        listener();
        expect(browser.contextMenus.create).toHaveBeenCalledWith(expect.objectContaining({ id: 'send-to-kokoro' }));
        expect(browser.contextMenus.create).toHaveBeenCalledWith(expect.objectContaining({ id: 'read-article-kokoro' }));
    });

    test('reader navigation shortcuts target only the active extension reader tab', async () => {
        const handler = browser.commands.onCommand.addListener.mock.calls[0][0];
        browser.tabs.query.mockResolvedValue([{ id: 55, url: 'moz-extension://uuid/reader.html' }]);
        await handler('nav-next');
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            action: 'KOKORO_READER_NAV', tabId: 55, direction: 'NAV_NEXT',
        });
        expect(browser.tabs.sendMessage).not.toHaveBeenCalled();

        browser.runtime.sendMessage.mockClear();
        await handler('nav-prev');
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            action: 'KOKORO_READER_NAV', tabId: 55, direction: 'NAV_PREV',
        });
        expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
    });

    test('ordinary webpages retain content-script sentence navigation', async () => {
        const handler = browser.commands.onCommand.addListener.mock.calls[0][0];
        browser.tabs.query.mockResolvedValue([{ id: 21, url: 'https://example.com/reader.html' }]);
        browser.tabs.sendMessage.mockResolvedValue();
        await handler('nav-next');
        expect(browser.tabs.sendMessage).toHaveBeenCalledWith(21, { action: 'NAV_NEXT' });
        await handler('nav-prev');
        expect(browser.tabs.sendMessage).toHaveBeenCalledWith(21, { action: 'NAV_PREV' });
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    });

    test('Should handle selection TTS action', async () => {
        const onClickedListener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
        const mockTab = { id: 123, title: 'Test Page' };
        const mockInfo = { menuItemId: 'send-to-kokoro', selectionText: 'Hello world' };

        await onClickedListener(mockInfo, mockTab);

        expect(reading()).toEqual(expect.objectContaining({
            pendingText: 'Hello world'
        }));
    });

    test('Should retry content script injection if message fails', async () => {
        const onClickedListener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
        const mockTab = { id: 124, title: 'Article Page' };
        const mockInfo = { menuItemId: 'read-article-kokoro' };

        // Mock sendMessage failures
        browser.tabs.sendMessage
            .mockRejectedValueOnce(new Error('PARSE_FAIL')) // Initial PARSE_ARTICLE
            .mockRejectedValueOnce(new Error('PING_FAIL'))  // PING in ensureContentScript
            .mockResolvedValueOnce({ text: 'Article content', content: [] }) // Retry PARSE_ARTICLE
            .mockResolvedValueOnce({}); // SHOW_PLAYER

        await onClickedListener(mockInfo, mockTab);

        console.log('SendMessage calls:', browser.tabs.sendMessage.mock.calls.map(c => (c[1] ? c[1].action : 'unknown')));

        expect(browser.scripting.executeScript).toHaveBeenCalled();
        const injectCall = browser.scripting.executeScript.mock.calls.find(
            (call) => call[0] && Array.isArray(call[0].files)
        );
        expect(injectCall).toBeDefined();
        const files = injectCall[0].files;
        expect(files).toEqual([
            'browser-polyfill.min.js',
            'readability.js',
            'overlay-position.js',
            'floating-mic-position.js',
            'page-spoken-highlight.js',
            'content.js'
        ]);
        expect(files.indexOf('overlay-position.js')).toBeLessThan(files.indexOf('content.js'));
        expect(files.indexOf('floating-mic-position.js')).toBeLessThan(files.indexOf('content.js'));
        expect(files.indexOf('page-spoken-highlight.js')).toBeLessThan(files.indexOf('content.js'));
    });

    describe('a selection of several paragraphs (#398)', () => {
        const content = ['Overview', 'It grew.'].map(text => ({ type: 'text', content: text, isSelected: true }));
        const choose = (info) => browser.contextMenus.onClicked.addListener.mock.calls[0][0](
            { menuItemId: 'send-to-kokoro', selectionText: 'Overview It grew.', ...info }, { id: 7, title: 'Page' });
        const asked = () => browser.tabs.sendMessage.mock.calls.filter(([, m]) => m.action === 'GET_SELECTION');

        beforeEach(() => {
            browser.storage.sync.get.mockResolvedValue({ ttsBackend: 'onnx', mode: 'stream', normalizationOptions: {} });
            browser.tabs.sendMessage.mockImplementation(async (_id, m) =>
                (m.action === 'GET_SELECTION' ? { content } : {}));
        });
        afterEach(() => browser.tabs.sendMessage.mockReset());

        test('the context menu asks the page for its blocks', async () => {
            await choose({ frameId: 0 });
            expect(asked()).toEqual([[7, { action: 'GET_SELECTION', text: 'Overview It grew.' }, { frameId: 0 }]]);
            expect(reading()).toMatchObject({ pendingText: 'Overview\n\nIt grew.', pendingContent: content });
        });

        test.each([
            ['a frame', { frameId: 3 }, null],
            ['a page without an answer', { frameId: 0 }, async (_id, m) => {
                if (m.action === 'GET_SELECTION') throw new Error('no receiver');
            }],
            ['a text field', { frameId: 0 }, async () => ({ content: [] })],
        ])('text in %s is read as before', async (_name, info, answer) => {
            if (answer) browser.tabs.sendMessage.mockImplementation(answer);
            await choose(info);
            expect(asked()).toHaveLength(answer ? 1 : 0);
            expect(reading()).toMatchObject({
                pendingText: 'Overview It grew.', pendingContent: [{ type: 'text', content: 'Overview It grew.' }],
            });
        });

        test('the floating button sends its blocks', async () => {
            const [listener] = browser.runtime.onMessage.addListener.mock.calls[0];
            await listener({ action: 'REQUEST_TTS', text: 'Overview\nIt grew.', content },
                { tab: { id: 8, title: 'Page' }, url: 'https://example.com/' }, jest.fn());
            for (let i = 0; i < 20 && !reading(); i++) await new Promise(r => setTimeout(r));
            expect(reading()).toMatchObject({ pendingText: 'Overview\n\nIt grew.', pendingContent: content });
        });
    });

    test.each(['', 'not a valid server URL', undefined])(
        'ONNX selection routes to local overlay without a usable server (%s)', async apiUrl => {
            browser.storage.sync.get.mockResolvedValue({
                ttsBackend: 'onnx', apiUrl,
                voice: 'af_sarah', mode: 'stream', normalizationOptions: {},
            });
            const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
            await listener(
                { menuItemId: 'send-to-kokoro', selectionText: 'Private selection' },
                { id: 7, title: 'Private page' }
            );
            expect(reading()).toEqual(expect.objectContaining({
                pendingTtsBackend: 'onnx', pendingText: 'Private selection',
                pendingApiUrl: null,
            }));
            expect(browser.tabs.sendMessage).toHaveBeenCalledWith(
                7, expect.objectContaining({ action: 'SHOW_PLAYER' })
            );
            expect(fetch.mock.calls.some(([url]) => String(url).includes('/audio/speech'))).toBe(false);
        }
    );

    test('SHOW_PLAYER_IN_TAB injects a missing content script, for extension pages only', async () => {
        const onMessage = browser.runtime.onMessage.addListener.mock.calls[0][0];
        const request = { action: 'SHOW_PLAYER_IN_TAB', tabId: 9, reading: { pendingText: 'Hi' } };
        browser.tabs.sendMessage.mockReset();
        browser.scripting.executeScript.mockClear();
        await onMessage(request, { tab: { id: 3 } });
        expect(browser.tabs.sendMessage).not.toHaveBeenCalled();

        browser.tabs.sendMessage
            .mockRejectedValueOnce(new Error('no receiver')) // SHOW_PLAYER
            .mockRejectedValueOnce(new Error('no receiver')) // PING
            .mockResolvedValueOnce({});
        expect(await onMessage(request, {})).toEqual({ success: true });
        expect(browser.scripting.executeScript).toHaveBeenCalledTimes(1);
        expect(browser.tabs.sendMessage).toHaveBeenLastCalledWith(
            9, { action: 'SHOW_PLAYER', mode: 'popup', readingId: expect.any(String) });
        expect(reading()).toEqual({ pendingText: 'Hi' });
    });

    describe('the text for a player', () => {
        const send = (request, sender) =>
            browser.runtime.onMessage.addListener.mock.calls[0][0](request, sender);
        const player = { url: 'moz-extension://uuid/overlay.html?reading=x', tab: { id: 7 } };
        const read = async (id = 7) => {
            await browser.contextMenus.onClicked.addListener.mock.calls[0][0](
                { menuItemId: 'send-to-kokoro', selectionText: 'Private text' }, { id, title: 'Page' });
            return browser.tabs.sendMessage.mock.calls.at(-1)[1].readingId;
        };

        beforeEach(() => browser.tabs.sendMessage.mockReset());

        test('goes once to the player in that tab, and never to local storage', async () => {
            const id = await read();
            expect(browser.storage.local.set).not.toHaveBeenCalled();
            expect(await send({ action: 'TAKE_READING', id }, player))
                .toMatchObject({ pendingText: 'Private text' });
            expect(await send({ action: 'TAKE_READING', id }, player)).toBeNull();
            expect(readings()).toEqual([]);
        });

        test.each([
            ['another tab', { ...player, tab: { id: 8 } }],
            ['a player outside of a tab', { url: player.url }],
            ['the script in a webpage', { url: 'https://example.com/', tab: { id: 7 } }],
        ])('does not go to %s', async (_name, sender) => {
            const id = await read();
            expect(await send({ action: 'TAKE_READING', id }, sender)).toBeNull();
            expect(readings()).toHaveLength(1);
        });

        test('does not go to a player that does not know the id', async () => {
            await read();
            for (const id of [undefined, '', 'guess']) {
                expect(await send({ action: 'TAKE_READING', id }, player)).toBeNull();
            }
        });

        test('is forgotten with its tab, or when the player cannot open', async () => {
            await read(7);
            await read(8);
            await browser.tabs.onRemoved.addListener.mock.calls[0][0](7);
            expect(readings().map(([key]) => key.split(':')[1])).toEqual(['8']);
            jest.spyOn(console, 'error').mockImplementation(() => {});
            browser.tabs.sendMessage.mockRejectedValue(new Error('no receiver'));
            browser.scripting.executeScript.mockRejectedValueOnce(new Error('not allowed'));
            await read(9);
            console.error.mockRestore();
            expect(readings()).toHaveLength(1);
        });

        test('that an earlier version left in local storage is removed', () => {
            browser.runtime.onInstalled.addListener.mock.calls[0][0]();
            expect(browser.storage.local.remove).toHaveBeenCalledWith(
                ['pendingText', 'pendingContent', 'pendingTitle']);
        });
    });

    describe('the active player (#207)', () => {
        const send = (request, sender) =>
            browser.runtime.onMessage.addListener.mock.calls[0][0](request, sender);
        const start = (tab, frameId) => send({ action: 'PLAYER_STARTED' }, { tab: { id: tab }, frameId });
        const shortcut = name => browser.commands.onCommand.addListener.mock.calls[0][0](name);
        const sent = () => browser.tabs.sendMessage.mock.calls.map(([tab, message, options]) =>
            [tab, options?.frameId, message.command || message.action]);
        let answers; // by tab and action or command

        beforeEach(() => {
            const stored = {};
            browser.storage.session = {
                get: jest.fn(async key => ({ [key]: stored[key] })),
                set: jest.fn(async items => { Object.assign(stored, items); }),
            };
            answers = {};
            browser.tabs.query.mockResolvedValue([{ id: 1, url: 'https://example.com/' }]);
            browser.tabs.sendMessage.mockReset();
            browser.tabs.sendMessage.mockImplementation(async (tab, message) => {
                const answer = answers[`${tab} ${message.command || message.action}`];
                if (answer instanceof Error) throw answer;
                return answer;
            });
        });

        afterEach(() => {
            browser.tabs.sendMessage.mockReset();
            delete browser.storage.session;
        });

        test('a new one replaces the one before it, but never itself', async () => {
            await start(7, 3);
            await start(7, 3);
            expect(sent()).toEqual([]);
            await Promise.all([start(8, 0), start(9, 5)]);
            expect(sent()).toEqual([[7, 3, 'PLAYER_REPLACED'], [8, 0, 'PLAYER_REPLACED']]);
        });

        test('one that is gone does not stop the next one', async () => {
            answers['7 PLAYER_REPLACED'] = new Error('no such tab');
            await start(7, 3);
            await start(8, 0);
            await start(9, 5);
            expect(sent().at(-1)).toEqual([8, 0, 'PLAYER_REPLACED']);
        });

        describe('in a tab that the browser has frozen, which answers nothing', () => {
            const never = new Promise(() => {});
            beforeEach(() => { jest.useFakeTimers(); });
            afterEach(() => { jest.useRealTimers(); });

            test('does not hold up the players after it', async () => {
                answers['7 PLAYER_REPLACED'] = never;
                void start(7, 3);
                void start(8, 0);
                void start(9, 5);
                await jest.advanceTimersByTimeAsync(0);
                expect(sent()).toEqual([[7, 3, 'PLAYER_REPLACED'], [8, 0, 'PLAYER_REPLACED']]);
            });

            test('leaves the shortcuts to the tab in front', async () => {
                await start(7, 3);
                answers['7 NAV_NEXT'] = never;
                void shortcut('nav-next');
                await jest.advanceTimersByTimeAsync(1000);
                expect(sent()).toEqual([[7, 3, 'NAV_NEXT'], [1, undefined, 'NAV_NEXT']]);
            });
        });

        test('gets the shortcuts, and the tab in front gets them if it cannot', async () => {
            await start(7, 3);
            answers['7 NAV_NEXT'] = true;
            await shortcut('nav-next');
            expect(sent()).toEqual([[7, 3, 'NAV_NEXT']]);
            answers['7 NAV_PREV'] = new Error('no such tab');
            await shortcut('nav-prev');
            expect(sent().slice(1)).toEqual([[7, 3, 'NAV_PREV'], [1, undefined, 'NAV_PREV']]);
        });

        test('Close Overlay closes the player in front first, then the active one', async () => {
            await start(7, 3);
            answers['1 CHECK_PLAYER_ACTIVE'] = { active: true };
            await shortcut('close-overlay');
            expect(sent().at(-1)).toEqual([1, undefined, 'REMOVE_PLAYER']);
            answers['1 CHECK_PLAYER_ACTIVE'] = { active: false };
            await shortcut('close-overlay');
            expect(sent().at(-1)).toEqual([7, 3, 'CLOSE']);
        });
    });

    describe('saving a file for a player without a downloads API (#197)', () => {
        const player = { url: 'moz-extension://uuid/overlay.html', tab: { id: 3, incognito: true } };
        const file = { action: 'SAVE_FILE', id: 'a', blob: new Blob(['x']),
            filename: 'Folder/one.mp3', saveAs: false };
        const send = (message, from = player) =>
            browser.runtime.onMessage.addListener.mock.calls[0][0](message, from);
        const change = (id, current) => [...listeners].forEach(fn => fn({ id, state: { current } }));
        const tick = () => new Promise(resolve => setTimeout(resolve, 0));
        let listeners;

        beforeEach(() => {
            listeners = new Set();
            browser.downloads = {
                download: jest.fn(async () => 5), cancel: jest.fn(async () => {}),
                onChanged: { addListener: fn => listeners.add(fn),
                    removeListener: fn => listeners.delete(fn) },
            };
            URL.createObjectURL = jest.fn(() => 'blob:file');
            URL.revokeObjectURL = jest.fn();
        });
        afterEach(() => { delete browser.downloads; });

        test('answers when the download has ended, and frees the file only then', async () => {
            const answer = send(file);
            await tick();
            expect(browser.downloads.download).toHaveBeenCalledWith({ url: 'blob:file',
                filename: 'Folder/one.mp3', saveAs: false, incognito: true });
            change(6, 'complete'); // another download
            change(5, 'in_progress');
            await tick();
            expect(URL.revokeObjectURL).not.toHaveBeenCalled();
            change(5, 'complete');
            await expect(answer).resolves.toEqual({ state: 'complete' });
            expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:file');
            expect(listeners.size).toBe(0);
        });

        test('the end may be reported before the download has an id', async () => {
            browser.downloads.download.mockImplementation(async () => { change(5, 'interrupted'); return 5; });
            await expect(send(file)).resolves.toEqual({ state: 'interrupted' });
        });

        test('cancelling stops the download, also after a Save As window', async () => {
            let choose;
            browser.downloads.download.mockReturnValue(new Promise((resolve) => { choose = resolve; }));
            const answer = send({ ...file, saveAs: true });
            await send({ action: 'CANCEL_SAVE_FILE', id: 'a' });
            expect(browser.downloads.cancel).not.toHaveBeenCalled();
            choose(5);
            await tick();
            expect(browser.downloads.cancel).toHaveBeenCalledWith(5);
            await send({ action: 'CANCEL_SAVE_FILE', id: 'a' });
            expect(browser.downloads.cancel).toHaveBeenCalledTimes(2);
            change(5, 'interrupted');
            await expect(answer).resolves.toEqual({ state: 'interrupted' });
        });

        test('passes on why the browser refused, and serves only the player', async () => {
            browser.downloads.download.mockRejectedValue(new Error('Download canceled by the user'));
            await expect(send(file)).resolves.toEqual(
                { state: 'interrupted', error: 'Download canceled by the user' });
            expect(URL.revokeObjectURL).toHaveBeenCalled();
            browser.downloads.download.mockClear();
            await expect(send(file, { url: 'https://evil.example/', tab: { id: 3 } }))
                .resolves.toBeUndefined();
            expect(browser.downloads.download).not.toHaveBeenCalled();
        });
    });

    describe('moving a player to a window of its own (#207)', () => {
        const sender = { url: 'moz-extension://uuid/overlay.html', tab: { id: 3 } };
        const request = { action: 'MOVE_PLAYER_TO_WINDOW', session: { index: 4 } };
        const send = (from = sender, message = request) =>
            browser.runtime.onMessage.addListener.mock.calls[0][0](message, from);
        const never = new Promise(() => {});
        let page; // what the content script of the source tab answers
        const opened = () => new URL((browser.windows || browser.tabs).create.mock.calls[0][0].url)
            .searchParams.get('windowSession');
        let stored;
        let listeners;

        beforeEach(() => {
            jest.useFakeTimers();
            jest.spyOn(console, 'warn').mockImplementation(() => {});
            stored = {};
            listeners = new Set();
            page = async () => ({ url: 'https://news.example/a#top', loadedAt: 11 });
            browser.tabs.sendMessage.mockImplementation((_, { action }) => {
                if (action === 'GET_PAGE') return page();
                if (action === 'CHECK_PLAYER_ACTIVE') return Promise.resolve({ active: false });
                return Promise.resolve();
            });
            browser.storage.session = {
                get: jest.fn(async key => (stored[key] ? { [key]: stored[key] } : {})),
                set: jest.fn(async (items) => { Object.assign(stored, items); }),
                remove: jest.fn(async (key) => {
                    delete stored[key];
                    for (const listener of listeners) listener({ [key]: { oldValue: {} } }, 'session');
                }),
            };
            jest.spyOn(browser.storage.onChanged, 'addListener')
                .mockImplementation(listener => listeners.add(listener));
            browser.storage.onChanged.removeListener = listener => listeners.delete(listener);
            browser.windows = { create: jest.fn(async () => ({})) };
            browser.tabs.create = jest.fn(async () => ({}));
        });

        afterEach(() => {
            jest.useRealTimers();
            console.warn.mockRestore();
            browser.storage.onChanged = { addListener: jest.fn() };
            delete browser.storage.session;
            delete browser.windows;
            delete browser.tabs.create;
        });

        test.each(['window', 'tab'])('succeeds once the %s has taken the session', async (kind) => {
            if (kind === 'tab') delete browser.windows; // Firefox on Android
            const answer = send();
            await jest.advanceTimersByTimeAsync(0);
            const key = 'playerWindow:' + opened();
            expect(stored).toEqual({ [key]: { index: 4, source: {
                url: 'https://news.example/a#top', loadedAt: 11, tabId: 3 } } });
            await browser.storage.session.remove(key);
            await expect(answer).resolves.toEqual({ success: true });
            expect(listeners.size).toBe(0);
        });

        test('fails and forgets the session when no window takes it', async () => {
            const answer = send();
            await jest.advanceTimersByTimeAsync(10_000);
            await expect(answer).resolves.toEqual({ success: false });
            expect(stored).toEqual({});
            expect(listeners.size).toBe(0);
        });

        test('a page that does not say what it is does not keep the player', async () => {
            page = () => Promise.reject(new Error('no receiver'));
            const answer = send();
            await jest.advanceTimersByTimeAsync(0);
            const key = 'playerWindow:' + opened();
            expect(stored[key].source).toBeNull();
            await browser.storage.session.remove(key);
            await expect(answer).resolves.toEqual({ success: true });
        });

        test('fails and forgets the session when the window cannot open', async () => {
            browser.windows.create.mockRejectedValue(new Error('refused'));
            await expect(send()).resolves.toEqual({ success: false });
            expect(stored).toEqual({});
        });

        test('a private page gets a private window', async () => {
            const answer = send({ ...sender, tab: { id: 3, incognito: true } });
            await jest.advanceTimersByTimeAsync(0);
            expect(browser.windows.create).toHaveBeenCalledWith(
                expect.objectContaining({ incognito: true }));
            await browser.storage.session.remove('playerWindow:' + opened());
            await expect(answer).resolves.toEqual({ success: true });
        });

        test('a private page keeps its player where there are only tabs', async () => {
            delete browser.windows;
            await expect(send({ ...sender, tab: { id: 3, incognito: true } }))
                .resolves.toEqual({ success: false });
            expect(browser.tabs.create).not.toHaveBeenCalled();
            expect(stored).toEqual({});
        });

        test('refuses the script in a webpage', async () => {
            await expect(send({ url: 'https://example.com/', tab: { id: 3 } }))
                .resolves.toEqual({ success: false });
            expect(stored).toEqual({});
        });

        describe('and back to its page', () => {
            const source = { url: 'https://news.example/a', loadedAt: 11, tabId: 3, windowId: 1 };
            const player = { url: sender.url + '?windowSession=x',
                tab: { id: 8, windowId: 2, incognito: false } };
            const goToPage = (from = player) => send(from, { action: 'GO_TO_SOURCE_PAGE', source });
            const moveBack = (from = player) =>
                send(from, { action: 'MOVE_PLAYER_TO_PAGE', session: { index: 4 }, source });
            const returned = () => browser.tabs.sendMessage.mock.calls
                .find(([, { action }]) => action === 'SHOW_PLAYER')?.[1].sessionId;
            let tab;

            beforeEach(() => {
                tab = { id: 3, windowId: 1 };
                browser.tabs.get = jest.fn(async () => {
                    if (!tab) throw new Error('No tab with id 3');
                    return tab;
                });
                browser.tabs.update = jest.fn(async () => ({}));
                browser.tabs.create.mockResolvedValue({ id: 5, windowId: 1 });
                browser.windows.update = jest.fn(async () => ({}));
                browser.windows.getAll = jest.fn(async () => [
                    { id: 6, incognito: true }, { id: 4, incognito: false }, { id: 1, incognito: false }]);
                browser.windows.create.mockResolvedValue({ tabs: [{ id: 9, windowId: 7 }] });
            });

            afterEach(() => {
                delete browser.tabs.get;
                delete browser.tabs.update;
            });

            test.each([
                ['is still there', async () => ({ url: source.url + '#part', loadedAt: 11 })],
                ['was loaded again', async () => ({ url: source.url, loadedAt: 12 })],
                ['has changed its address', async () => ({ url: source.url + '/2', loadedAt: 11 })],
                ['is frozen', () => never],
            ])('Go to page shows the tab if the page %s', async (_, answer) => {
                page = answer;
                const found = goToPage();
                await jest.advanceTimersByTimeAsync(1000);
                await expect(found).resolves.toEqual(source);
                expect(browser.tabs.update).toHaveBeenCalledWith(3, { active: true });
                expect(browser.windows.update).toHaveBeenCalledWith(1, { focused: true });
                expect(browser.tabs.create).not.toHaveBeenCalled();
            });

            describe('in a tab that the browser has unloaded', () => {
                const replace = (newId, oldId) =>
                    browser.tabs.onReplaced.addListener.mock.calls[0][0](newId, oldId);

                beforeEach(() => {
                    tab.discarded = true;
                    page = () => Promise.reject(new Error('no receiver'));
                });

                test('Go to page shows it', async () => {
                    await expect(goToPage()).resolves.toEqual(source);
                });

                test('Go to page finds it when it has another id now', async () => {
                    replace(30, 3);
                    replace(31, 30);
                    browser.tabs.get.mockImplementation(async (id) => {
                        if (id !== 31) throw new Error('No tab with id ' + id);
                        return { ...tab, id };
                    });
                    await expect(goToPage()).resolves.toEqual({ ...source, tabId: 31 });
                    expect(browser.tabs.update).toHaveBeenCalledWith(31, { active: true });
                    expect(browser.tabs.create).not.toHaveBeenCalled();
                });

                test('the player waits until the page is loaded again', async () => {
                    const answer = moveBack();
                    await jest.advanceTimersByTimeAsync(3000);
                    expect(browser.tabs.update).toHaveBeenCalledWith(3, { active: true });
                    expect(returned()).toBeUndefined();
                    page = async () => ({ url: source.url, loadedAt: 12 });
                    await jest.advanceTimersByTimeAsync(200);
                    await send(sender, { action: 'TAKE_RETURNED_SESSION', id: returned() });
                    await expect(answer).resolves.toEqual({ success: true });
                });
            });

            test.each([
                ['is closed', () => { tab = null; }],
                ['shows another page', () => {
                    page = async () => ({ url: 'https://other.example/', loadedAt: 12 });
                }],
                ['shows a page of the browser', () => {
                    page = () => Promise.reject(new Error('no receiver'));
                }],
            ])('Go to page opens the address again if the tab %s', async (_, change) => {
                change();
                await expect(goToPage()).resolves.toEqual({ url: source.url, tabId: 5, windowId: 1 });
                expect(browser.tabs.create).toHaveBeenCalledWith({ url: source.url, windowId: 1 });
                expect(browser.tabs.update).toHaveBeenCalledWith(5, { active: true });
            });

            describe('after Go to page has opened the address again', () => {
                const reopened = { url: source.url, tabId: 5, windowId: 1 };
                const goAgain = () => send(player, { action: 'GO_TO_SOURCE_PAGE', source: reopened });
                const moveAgain = () => send(player,
                    { action: 'MOVE_PLAYER_TO_PAGE', session: { index: 4 }, source: reopened });

                beforeEach(() => {
                    tab = { id: 5, windowId: 1, status: 'complete' };
                    page = () => Promise.reject(new Error('no receiver'));
                });

                test('a page of the browser is not taken for the page', async () => {
                    await goAgain();
                    expect(browser.tabs.create).toHaveBeenCalledTimes(1);
                    await expect(moveAgain()).resolves.toEqual({ success: false, reason: 'gone' });
                });

                test('a page that still loads is not opened twice', async () => {
                    tab.status = 'loading';
                    await expect(goAgain()).resolves.toEqual(reopened);
                    expect(browser.tabs.create).not.toHaveBeenCalled();
                });

                test('the player waits until the page has loaded', async () => {
                    tab.status = 'loading';
                    const answer = moveAgain();
                    await jest.advanceTimersByTimeAsync(3000);
                    expect(returned()).toBeUndefined();
                    page = async () => ({ url: source.url, loadedAt: 12 });
                    await jest.advanceTimersByTimeAsync(200);
                    await send({ ...sender, tab: { id: 5 } },
                        { action: 'TAKE_RETURNED_SESSION', id: returned() });
                    await expect(answer).resolves.toEqual({ success: true });
                });
            });

            test('a private page opens only in a private window', async () => {
                tab = null;
                const privately = { ...player, tab: { ...player.tab, incognito: true } };
                await goToPage(privately);
                expect(browser.tabs.create).toHaveBeenCalledWith({ url: source.url, windowId: 6 });
                browser.windows.getAll.mockResolvedValue([{ id: 1, incognito: false }]);
                await expect(goToPage(privately)).resolves.toMatchObject({ tabId: 9, windowId: 7 });
                expect(browser.windows.create)
                    .toHaveBeenCalledWith({ url: source.url, incognito: true });
                delete browser.windows; // Firefox on Android
                await expect(goToPage(privately)).resolves.toBeNull();
                expect(browser.tabs.create).toHaveBeenCalledTimes(1);
            });

            test('the player in the page gets the session once, in the right tab', async () => {
                const answer = moveBack();
                await jest.advanceTimersByTimeAsync(0);
                expect(browser.tabs.update).toHaveBeenCalledWith(3, { active: true });
                const take = { action: 'TAKE_RETURNED_SESSION', id: returned() };
                await expect(send({ url: 'https://news.example/a', tab: { id: 3 } }, take))
                    .resolves.toBeNull();
                await expect(send({ ...sender, tab: { id: 4 } }, take)).resolves.toBeNull();
                await expect(send(sender, take)).resolves.toEqual({ index: 4 });
                await expect(answer).resolves.toEqual({ success: true });
                await expect(send(sender, take)).resolves.toBeNull();
                expect(stored).toEqual({});
            });

            test('the window keeps the player when the page is gone or has another one', async () => {
                browser.tabs.sendMessage.mockImplementation((_, { action }) => (
                    action === 'GET_PAGE' ? page() : Promise.resolve({ active: true })));
                await expect(moveBack()).resolves.toEqual({ success: false, reason: 'busy' });
                tab = null;
                await expect(moveBack()).resolves.toEqual({ success: false, reason: 'gone' });
                expect(browser.tabs.update).not.toHaveBeenCalled();
                expect(stored).toEqual({});
            });

            test('the window comes to the front again when the page does not take over', async () => {
                const answer = moveBack();
                await jest.advanceTimersByTimeAsync(10_000);
                await expect(answer).resolves.toEqual({ success: false });
                expect(browser.windows.update).toHaveBeenLastCalledWith(2, { focused: true });
                expect(stored).toEqual({});
            });

            test('refuses the script in a webpage', async () => {
                const script = { url: 'https://example.com/', tab: { id: 3 } };
                await expect(goToPage(script)).resolves.toBeNull();
                await expect(moveBack(script)).resolves.toEqual({ success: false });
                expect(browser.tabs.get).not.toHaveBeenCalled();
            });
        });
    });

    test('ONNX article action opens full local player and never sends server audio', async () => {
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'onnx', apiUrl: 'http://private-server.example/v1/',
            mode: 'stream', normalizationOptions: {},
        });
        browser.tabs.sendMessage.mockResolvedValue({ text: 'Hello world.',
            content: [{ type: 'text', content: 'Hello world.' }] });
        const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
        await listener({ menuItemId: 'read-article-kokoro' },
            { id: 19, title: 'Article' });
        expect(reading()).toEqual(expect.objectContaining({
            pendingTtsBackend: 'onnx', pendingText: 'Hello world.',
            pendingApiUrl: null,
        }));
        expect(browser.tabs.sendMessage).toHaveBeenCalledWith(
            19, { action: 'SHOW_PLAYER', mode: 'full', readingId: expect.any(String) }
        );
        expect(fetch.mock.calls.some(([url]) => String(url).includes('/audio/speech'))).toBe(false);
    });

    test('MediaPipe playback migrates legacy localVoice when mediaPipeVoice is unset (#59)', async () => {
        browser.storage.sync.get.mockImplementation(async (defaults = {}) => ({
            ...defaults,
            ttsBackend: 'mediapipe',
            apiUrl: 'http://127.0.0.1:8880/v1/',
            mediaPipeVariant: 'cpu',
            localVoice: 'af_bella',
            voice: 'af_sarah(5)+af_nicole(3)',
            mode: 'stream',
            normalizationOptions: {},
        }));
        const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
        await listener(
            { menuItemId: 'send-to-kokoro', selectionText: 'Legacy voice upgrade' },
            { id: 27, title: 'Upgrade page' }
        );
        expect(reading()).toEqual(expect.objectContaining({
            pendingTtsBackend: 'mediapipe',
            pendingLocalVoice: 'af_bella',
        }));
        const getArg = browser.storage.sync.get.mock.calls.at(-1)[0];
        // Must be requested, but its default must not mask localVoice.
        expect(getArg.mediaPipeVoice).toBe('');
    });

    describe('reading list (#201)', () => {
        const page = { id: 31, title: 'Story', url: 'https://news.example.com/a?id=1' };
        let stored;

        beforeEach(() => {
            globalThis.TextEncoder ??= require('node:util').TextEncoder; // jsdom has none
            Object.defineProperty(globalThis, 'crypto', {
                value: require('node:crypto').webcrypto, configurable: true,
            });
            stored = {};
            browser.storage.local.get.mockImplementation(async (defaults) => ({ ...defaults, ...stored }));
            browser.storage.local.set.mockImplementation(async (values) => {
                Object.assign(stored, values);
            });
            browser.tabs.sendMessage.mockResolvedValue({
                text: 'One. Two.', content: [{ type: 'text', content: 'One.', html: '<b>One.</b>' },
                    { type: 'image', src: 'https://x.test/i.png' }, { type: 'text', content: 'Two.' }],
            });
        });

        test.each([['queue-article', 'queued'], ['save-article', 'saved']])(
            '%s keeps the text and opens no player', async (menuItemId, status) => {
                await browser.contextMenus.onClicked.addListener.mock.calls[0][0]({ menuItemId }, page);
                const [item] = stored.readLaterList;
                expect(item).toMatchObject({ title: 'Story', url: page.url, status, characters: 8 });
                expect(stored['readLaterText:' + item.id]).toEqual(
                    [{ type: 'text', content: 'One.' }, { type: 'text', content: 'Two.' }]);
                expect(stored.pendingText).toBeUndefined();
            });

        test('the popup can add the open page, but a web page cannot', async () => {
            browser.tabs.query.mockResolvedValue([page]);
            const listener = browser.runtime.onMessage.addListener.mock.calls[0][0];
            await listener({ action: 'SAVE_ARTICLE', queue: true }, { tab: page });
            expect(stored.readLaterList).toBeUndefined();
            expect(await listener({ action: 'SAVE_ARTICLE', queue: true }, {}))
                .toEqual({ success: true, message: 'Added to the queue.' });
            browser.tabs.sendMessage.mockResolvedValue({ text: '' });
            expect(await listener({ action: 'SAVE_ARTICLE', queue: true }, {}))
                .toMatchObject({ success: false });
            expect(stored.readLaterList).toHaveLength(1);
        });
    });

    describe('site profiles (#205)', () => {
        const site = 'https://news.example.com';
        const read = async (url, { backend = 'mediapipe', enabled = true } = {}) => {
            browser.storage.sync.get.mockImplementation(async (defaults) => ({
                ...defaults, ttsBackend: backend, voice: 'af_sarah', mediaPipeVoice: 'af_sky',
            }));
            browser.storage.local.get.mockImplementation(async (defaults) => ({
                ...defaults,
                siteProfiles: { [site]: { enabled, settings: {
                    voice: 'af_bella', mediaPipeVoice: 'bf_emma', defaultSpeed: '1.5',
                    skipRules: { links: true }, ttsBackend: 'fastapi', apiUrl: 'https://evil.test/',
                } } },
            }));
            const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
            await listener({ menuItemId: 'send-to-kokoro', selectionText: 'Some text.' },
                { id: 31, title: 'Page', url });
            return reading();
        };

        test('a page gets its own settings, and never another backend or server', async () => {
            expect(await read(site + '/story?id=1#top')).toMatchObject({
                pendingTtsBackend: 'mediapipe', pendingApiUrl: null,
                pendingLocalVoice: 'bf_emma', pendingVoice: 'af_bella',
                pendingSiteSettings: { defaultSpeed: '1.5', skipRules: { links: true } },
            });
        });

        test.each([
            'https://example.com/', 'https://evil-news.example.com/', 'http://news.example.com/',
            'https://news.example.com:8443/', 'https://news.example.com.evil.test/', undefined,
        ])('%s uses the general settings', async (url) => {
            expect(await read(url)).toMatchObject({
                pendingLocalVoice: 'af_sky', pendingVoice: 'af_sarah', pendingSiteSettings: {},
            });
        });

        test('a profile that is off changes nothing', async () => {
            expect((await read(site + '/', { enabled: false })).pendingLocalVoice).toBe('af_sky');
        });
    });

    test('MediaPipe playback uses the stored mediaPipeVoice', async () => {
        const stored = {
            ttsBackend: 'mediapipe', mediaPipeVoice: 'bf_emma', localVoice: 'af_bella',
        };
        // Like the browser, return only the keys that were asked for.
        browser.storage.sync.get.mockImplementation(async (defaults) => ({
            ...defaults,
            ...Object.fromEntries(Object.entries(stored).filter(([key]) => key in defaults)),
        }));
        const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
        await listener(
            { menuItemId: 'send-to-kokoro', selectionText: 'Chosen voice' },
            { id: 28, title: 'Page' }
        );
        expect(reading()).toEqual(expect.objectContaining({
            pendingLocalVoice: 'bf_emma',
        }));
    });

    test.each(['', 'not a valid server URL', undefined])(
        'MediaPipe selection works without a usable server URL (%s)', async apiUrl => {
            browser.storage.sync.get.mockResolvedValue({
                ttsBackend: 'mediapipe', apiUrl, mediaPipeVariant: 'cpu',
                localVoice: 'af_heart', voice: 'af_sarah', mode: 'stream',
                normalizationOptions: {},
            });
            const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
            await listener(
                { menuItemId: 'send-to-kokoro', selectionText: 'Private offline sentence' },
                { id: 17, title: 'Private page' }
            );
            expect(reading()).toEqual(expect.objectContaining({
                pendingTtsBackend: 'mediapipe',
                pendingText: 'Private offline sentence',
                pendingApiUrl: null,
            }));
            expect(browser.tabs.sendMessage).toHaveBeenCalledWith(
                17, expect.objectContaining({ action: 'SHOW_PLAYER' })
            );
            // Background startup may independently check a server health URL.
            // Offline synthesis must never send speech text or request server audio.
            expect(fetch.mock.calls.every(([url]) => !String(url).includes('/audio/speech'))).toBe(true);
        }
    );

    test('MediaPipe download mode remains offline and tells users how to save WAV', async () => {
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'mediapipe',
            apiUrl: 'http://private-server.example/v1/',
            mediaPipeVariant: 'cpu', localVoice: 'af_heart',
            voice: 'af_sarah', mode: 'download', normalizationOptions: {},
        });
        const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
        fetch.mockClear();
        await listener({ menuItemId: 'send-to-kokoro', selectionText: 'Local text' },
            { id: 18, title: 'Local selection' });
        expect(reading()).toEqual(expect.objectContaining({
            pendingTtsBackend: 'mediapipe', pendingApiUrl: null,
            pendingText: 'Local text',
        }));
        expect(browser.tabs.sendMessage).toHaveBeenCalledWith(18,
            expect.objectContaining({ action: 'SHOW_PLAYER' }));
        expect(browser.notifications.create).toHaveBeenCalledWith(expect.objectContaining({
            message: expect.stringMatching(/Save.*WAV/i),
        }));
        expect(fetch).not.toHaveBeenCalled();
        expect(browser.downloads).toBeUndefined();
    });

    test.each([
        ['Вијести дана – РТЦГ', 'вијести_дана_ртцг.mp3'],
        ['東京の天気', '東京の天気.mp3'],
        ['Café résumé', 'café_résumé.mp3'],
        ['../a\\b: "c"?', 'a_b_c.mp3'],
        ['★ — ★', 'audio.mp3'],
        ['', 'audio.mp3'],
        ['語'.repeat(300), '語'.repeat(80) + '.mp3'],
        ['𝗔'.repeat(300), '𝗔'.repeat(60) + '.mp3'],
        ['a'.repeat(300), 'a'.repeat(80) + '.mp3'],
        ['Con', 'con_.mp3'],
        ['PRN', 'prn_.mp3'],
        ['aux!', 'aux_.mp3'],
        ['nul', 'nul_.mp3'],
        ['COM1', 'com1_.mp3'],
        ['Lpt9', 'lpt9_.mp3'],
        ['Contact', 'contact.mp3'],
        ['COM10', 'com10.mp3'],
        ['Con Air', 'con_air.mp3'],
    ])('download filename for title "%s" (#265, #345)', async (title, filename) => {
        const ua = jest.spyOn(navigator, 'userAgent', 'get')
            .mockReturnValue('Mozilla/5.0 Chrome/120.0.0.0');
        browser.downloads = { download: jest.fn(() => Promise.resolve(42)) };
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'fastapi', apiUrl: 'http://127.0.0.1:8880/v1/',
            voice: 'af_sarah', mode: 'download', normalizationOptions: {},
        });
        const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
        await listener({ menuItemId: 'send-to-kokoro', selectionText: 'Text' }, { id: 34, title });
        expect(browser.downloads.download).toHaveBeenCalledWith(
            expect.objectContaining({ filename }));
        delete browser.downloads;
        ua.mockRestore();
    });

    test('FastAPI download uses data URL on Chromium (blob: rejected in SW)', async () => {
        const ua = jest.spyOn(navigator, 'userAgent', 'get')
            .mockReturnValue('Mozilla/5.0 Chrome/120.0.0.0');
        browser.downloads = {
            download: jest.fn(() => Promise.resolve(42)),
        };
        global.URL.createObjectURL = jest.fn(() => 'blob:should-not-use');
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'fastapi',
            apiUrl: 'http://127.0.0.1:8880/v1/',
            voice: 'af_sarah', mode: 'download', normalizationOptions: {},
        });
        const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
        fetch.mockClear();
        await listener(
            { menuItemId: 'send-to-kokoro', selectionText: 'Download me' },
            { id: 33, title: 'Download Page' }
        );
        expect(fetch.mock.calls.some(([url]) =>
            String(url).includes('/audio/speech'))).toBe(true);
        expect(URL.createObjectURL).not.toHaveBeenCalled();
        expect(browser.downloads.download).toHaveBeenCalledWith(
            expect.objectContaining({
                filename: expect.stringMatching(/\.mp3$/),
                url: expect.stringMatching(/^data:audio/),
                saveAs: false,
            })
        );
        delete browser.downloads;
        delete global.URL.createObjectURL;
        ua.mockRestore();
    });

    describe('FastAPI download of a selection', () => {
        const start = (settings) => {
            browser.downloads = { download: jest.fn(() => Promise.resolve(42)) };
            browser.storage.sync.get.mockResolvedValue({
                ttsBackend: 'fastapi', apiUrl: 'http://127.0.0.1:8880/v1/',
                voice: 'af_sarah', mode: 'download', normalizationOptions: {}, ...settings,
            });
            fetch.mockClear();
            const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
            return listener({ menuItemId: 'send-to-kokoro', selectionText: 'Hegel wrote, and Hegelian.' },
                { id: 35, title: 'Page' });
        };
        const sent = () => JSON.parse(fetch.mock.calls.find(([url]) =>
            String(url).includes('/audio/speech'))[1].body).input;

        afterEach(() => {
            delete browser.downloads;
            delete browser.runtime.getPlatformInfo;
        });

        test('uses the pronunciation dictionary (#374)', async () => {
            const rule = { match: 'Hegel', replacement: 'Haygul', enabled: true };
            await start({ customPronunciations: { version: 1, rules: [rule] } });
            expect(sent()).toBe('Haygul wrote, and Hegelian.');
            await start({ customPronunciations: { version: 1, rules: [{ ...rule, enabled: false }] } });
            expect(sent()).toBe('Hegel wrote, and Hegelian.');
            await start({});
            expect(sent()).toBe('Hegel wrote, and Hegelian.');
        });

        test.each([
            ['the file is saved', () => ({ ok: true, blob: async () => new Blob(['mp3']) }), 1, /Generating/],
            ['the server fails', () => ({ ok: false, status: 500, text: async () => 'broken' }), 0, /500 broken/],
            ['the connection is lost', () => { throw new Error('Failed to fetch'); }, 0, /Connection failed/],
        ])('keeps the worker alive until %s (#373)', async (_name, answer, saved, message) => {
            const original = fetch.getMockImplementation();
            browser.runtime.getPlatformInfo = jest.fn(() => Promise.reject(new Error('ignored')));
            jest.useFakeTimers();
            try {
                let finish;
                fetch.mockImplementation((url, options) => (String(url).includes('/audio/speech')
                    ? new Promise((resolve) => { finish = resolve; }).then(answer)
                    : original(url, options)));
                const done = start({});
                await jest.advanceTimersByTimeAsync(125_000);
                expect(browser.runtime.getPlatformInfo).toHaveBeenCalledTimes(6);
                finish();
                jest.useRealTimers();
                await done;
                expect(browser.downloads.download).toHaveBeenCalledTimes(saved);
                expect(browser.notifications.create).toHaveBeenLastCalledWith(
                    expect.objectContaining({ message: expect.stringMatching(message) }));
            } finally {
                jest.useRealTimers();
                fetch.mockImplementation(original);
            }
        });
    });

    test('FastAPI download uses blob URL on Firefox and defers revoke', async () => {
        const ua = jest.spyOn(navigator, 'userAgent', 'get')
            .mockReturnValue('Mozilla/5.0 Firefox/120.0');
        const listeners = new Set();
        browser.downloads = {
            download: jest.fn(() => Promise.resolve(7)),
            onChanged: {
                addListener: jest.fn(fn => listeners.add(fn)),
                removeListener: jest.fn(fn => listeners.delete(fn)),
            },
        };
        global.URL.createObjectURL = jest.fn(() => 'blob:firefox-mp3');
        global.URL.revokeObjectURL = jest.fn();
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'fastapi',
            apiUrl: 'http://127.0.0.1:8880/v1/',
            voice: 'af_sarah', mode: 'download', normalizationOptions: {},
        });
        const listener = browser.contextMenus.onClicked.addListener.mock.calls[0][0];
        await listener(
            { menuItemId: 'send-to-kokoro', selectionText: 'Download me' },
            { id: 34, title: 'Download Page' }
        );
        expect(URL.createObjectURL).toHaveBeenCalled();
        expect(browser.downloads.download).toHaveBeenCalledWith(
            expect.objectContaining({
                filename: expect.stringMatching(/\.mp3$/),
                url: 'blob:firefox-mp3',
                saveAs: false,
            })
        );
        expect(URL.revokeObjectURL).not.toHaveBeenCalled();
        expect(listeners.size).toBe(1);
        for (const fn of [...listeners]) {
            fn({ id: 7, state: { current: 'complete' } });
        }
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:firefox-mp3');
        expect(listeners.size).toBe(0);
        delete browser.downloads;
        delete global.URL.createObjectURL;
        delete global.URL.revokeObjectURL;
        ua.mockRestore();
    });

    test('capability discovery is read-only and never probes FastAPI or local models', async () => {
        const listener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        fetch.mockClear();
        browser.storage.sync.get.mockClear();
        const result = await listener({ action: 'GET_TTS_BACKEND_CAPABILITIES' }, {});
        expect(result.success).toBe(true);
        expect(result.capabilities.map(entry => entry.id))
            .toEqual(['fastapi', 'mediapipe', 'onnx']);
        expect(result.capabilities[1]).toEqual(expect.objectContaining({
            execution: 'on-device',
            modelStatus: 'not-checked',
            readiness: 'requires-runtime-check',
        }));
        expect(result.capabilities[2].phonemeSynthesis).toBe('diagnostic-only');
        expect(fetch).not.toHaveBeenCalled();
        expect(browser.storage.sync.get).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    });

    test('capabilities can be queried for one backend without falling back to server', async () => {
        const listener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        fetch.mockClear();
        expect(await listener({
            action: 'GET_TTS_BACKEND_CAPABILITIES', backend: 'onnx',
        }, {})).toEqual({
            success: true, capabilities: [expect.objectContaining({
                id: 'onnx', execution: 'on-device', textSynthesis: 'experimental',
            })],
        });
        expect(await listener({
            action: 'GET_TTS_BACKEND_CAPABILITIES', backend: 'untrusted',
        }, {})).toEqual(expect.objectContaining({
            success: false, kind: 'invalid-backend',
        }));
        expect(fetch).not.toHaveBeenCalled();
    });

    test('local fetch messages cannot fall through to FastAPI HTTP', async () => {
        browser.storage.sync.get.mockResolvedValue({ ttsBackend: 'mediapipe' });
        const handler = browser.runtime.onMessage.addListener.mock.calls[0][0];
        const result = await handler({
            action: 'FETCH_TTS_AUDIO', backend: 'mediapipe',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'Private text' },
        }, {});
        expect(result).toMatchObject({
            success: false, kind: 'local-backend-selected', backend: 'mediapipe',
        });
        expect(fetch.mock.calls.some(([url]) => String(url).includes('/audio/speech'))).toBe(false);
    });

    test('Should handle FETCH_TTS_AUDIO message', async () => {
        const onMessageListener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        const mockRequest = {
            action: 'FETCH_TTS_AUDIO',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'Test' }
        };

        const result = await onMessageListener(mockRequest, {});

        expect(result.success).toBe(true);
        expect(result.dataUrl).toBe('data:audio/mpeg;base64,...');
        expect(Number.isFinite(result.firstBodyByteMs)).toBe(true);
        expect(result.firstBodyByteMs).toBeGreaterThanOrEqual(0);
        expect(global.fetch).toHaveBeenCalledWith(
            'http://localhost:8880/v1/audio/speech',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ input: 'Test' }),
                signal: expect.any(AbortSignal),
            })
        );
    });

    describe('while a player waits (#406)', () => {
        const send = message => browser.runtime.onMessage.addListener.mock.calls[0][0](
            message, { url: 'moz-extension://uuid/overlay.html', tab: { id: 3 } });
        const calls = () => browser.runtime.getPlatformInfo.mock.calls.length;

        beforeEach(() => {
            browser.runtime.getPlatformInfo = jest.fn(async () => ({}));
            jest.useFakeTimers();
        });
        afterEach(() => {
            jest.useRealTimers();
            delete browser.runtime.getPlatformInfo;
            delete browser.downloads;
        });

        test('the background stays alive until the server answers or the player stops', async () => {
            const original = fetch.getMockImplementation();
            const request = { action: 'FETCH_TTS_AUDIO', requestId: 'slow',
                endpoint: 'http://localhost:8880/v1/audio/speech', payload: { input: 'Test' } };
            try {
                fetch.mockImplementation((url, { signal }) => new Promise((_, reject) => {
                    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                }));
                const answer = send(request);
                await jest.advanceTimersByTimeAsync(125_000);
                expect(calls()).toBe(6);
                await send({ action: 'CANCEL_FETCH_TTS_AUDIO', requestId: 'slow' });
                await expect(answer).resolves.toMatchObject({ success: false, aborted: true });
                await jest.advanceTimersByTimeAsync(60_000);
                expect(calls()).toBe(6);
            } finally {
                fetch.mockImplementation(original);
            }
        });

        test('the background stays alive while Save As is open', async () => {
            URL.createObjectURL = jest.fn(() => 'blob:file');
            URL.revokeObjectURL = jest.fn();
            let choose;
            browser.downloads = {
                download: jest.fn(() => new Promise((_, reject) => { choose = reject; })),
                onChanged: { addListener: jest.fn(), removeListener: jest.fn() },
            };
            const answer = send({ action: 'SAVE_FILE', id: 'a', blob: new Blob(['x']), filename: 'a.mp3', saveAs: true });
            await jest.advanceTimersByTimeAsync(125_000);
            expect(calls()).toBe(6);
            expect(URL.revokeObjectURL).not.toHaveBeenCalled();
            choose(new Error('Download canceled by the user'));
            await expect(answer).resolves.toMatchObject({ state: 'interrupted' });
            await jest.advanceTimersByTimeAsync(60_000);
            expect(calls()).toBe(6);
        });
    });

    test('FETCH_TTS_AUDIO sends the stored API key as a Bearer header', async () => {
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'fastapi', apiUrl: 'http://localhost:8880/v1/', apiKey: 'kok-1',
        });
        const onMessageListener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        const result = await onMessageListener({
            action: 'FETCH_TTS_AUDIO',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'Test' },
        }, {});
        expect(result.success).toBe(true);
        expect(global.fetch).toHaveBeenCalledWith(
            'http://localhost:8880/v1/audio/speech',
            expect.objectContaining({
                headers: expect.objectContaining({
                    'Content-Type': 'application/json',
                    Authorization: 'Bearer kok-1',
                }),
            })
        );
    });

    test.each([
        ['another server, such as that of a player opened earlier',
            'https://old.example/v1/audio/speech', 'https://new.example/v1/'],
        ['another server on plain HTTP',
            'http://192.168.1.9:8880/v1/audio/speech', 'https://new.example/v1/'],
        ['the saved server on plain HTTP',
            'http://192.168.1.9:8880/v1/audio/speech', 'http://192.168.1.9:8880/v1/'],
    ])('FETCH_TTS_AUDIO keeps the API key from %s', async (_name, endpoint, apiUrl) => {
        browser.storage.sync.get.mockResolvedValue({
            ttsBackend: 'fastapi', apiUrl, apiKey: 'kok-1',
        });
        const onMessageListener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        await onMessageListener({
            action: 'FETCH_TTS_AUDIO', endpoint, payload: { input: 'Test' },
        }, {});
        const [, options] = global.fetch.mock.calls.find(([url]) => url === endpoint);
        expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
    });

    test('FETCH_TTS_AUDIO without a key sends no Authorization header', async () => {
        const onMessageListener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        await onMessageListener({
            action: 'FETCH_TTS_AUDIO',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'Test' },
        }, {});
        const [, options] = global.fetch.mock.calls.find(
            ([url]) => url === 'http://localhost:8880/v1/audio/speech');
        expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
    });

    test('the toolbar probe authenticates with the stored API key', async () => {
        const { probeFastApiToolbarStatus } = require('../background.js');
        global.fetch.mockResolvedValue({
            ok: true, json: async () => ({ status: 'ok' }),
        });
        const status = await probeFastApiToolbarStatus('http://localhost:8880/v1/', 'kok-1');
        expect(status.kind).toBe('ready');
        expect(global.fetch).toHaveBeenCalledWith(
            'http://localhost:8880/v1/test',
            expect.objectContaining({
                headers: { Authorization: 'Bearer kok-1' },
            })
        );
    });

    test('the toolbar probe sends no header without a key', async () => {
        const { probeFastApiToolbarStatus } = require('../background.js');
        global.fetch.mockResolvedValue({
            ok: true, json: async () => ({ status: 'ok' }),
        });
        await probeFastApiToolbarStatus('http://localhost:8880/v1/');
        expect(global.fetch.mock.calls[0][1].headers).toEqual({});
    });

    describe('server audio that is passed on while it arrives (#209)', () => {
        const request = {
            action: 'FETCH_TTS_AUDIO', requestId: 'r1',
            endpoint: 'http://localhost:8880/v1/audio/speech', payload: { input: 'Hi' },
        };
        const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });
        let reads;

        function connect({ name = 'kokoro-clip:r1', url = 'moz-extension://uuid/overlay.html' } = {}) {
            const listeners = {};
            const port = {
                name, sender: { url }, postMessage: jest.fn(),
                onMessage: { addListener: (listener) => { listeners.message = listener; } },
                onDisconnect: { addListener: (listener) => { listeners.disconnect = listener; } },
                acknowledge: () => { listeners.message({ received: true }); return settle(); },
                close: () => { listeners.disconnect(); return settle(); },
            };
            browser.runtime.onConnect.addListener.mock.calls[0][0](port);
            return port;
        }

        function respond(type = 'audio/mpeg', pieces = ['ab', '', 'c']) {
            reads = 0;
            fetch.mockResolvedValue({
                ok: true, status: 200, headers: { get: () => type },
                blob: async () => new Blob(pieces, { type }),
                body: { getReader: () => ({
                    cancel: jest.fn(async () => {}),
                    async read() {
                        const piece = pieces[reads++];
                        return piece === undefined ? { done: true } :
                            { done: false, value: Uint8Array.from(piece, (c) => c.charCodeAt(0)) };
                    },
                }) },
            });
        }
        const send = () => browser.runtime.onMessage.addListener.mock.calls[0][0](request, {});

        test('reads the next piece only after the player has the last one', async () => {
            respond();
            const port = connect();
            const answer = send();
            await settle();
            expect(port.postMessage.mock.calls).toEqual([[{ chunk: btoa('ab') }]]);
            expect(reads).toBe(1);
            await port.acknowledge();
            expect(port.postMessage).toHaveBeenLastCalledWith({ chunk: btoa('c') });
            await port.acknowledge();
            const result = await answer;
            expect(result).toMatchObject({ success: true, sentBytes: 3 });
            expect(result.firstBodyByteMs).toBeGreaterThanOrEqual(0);
            expect(result.dataUrl).toBeUndefined();
        });

        test('a player that goes away stops the request', async () => {
            respond();
            const port = connect();
            const answer = send();
            await settle();
            await port.close();
            expect(await answer).toMatchObject({ success: false, aborted: true });
            const [, options] = fetch.mock.calls.find(([url]) => url === request.endpoint);
            expect(options.signal.aborted).toBe(true);
            expect(reads).toBe(1);
        });

        test.each([
            ['another format', 'audio/wav', {}],
            ['a port of a web page', 'audio/mpeg', { url: 'https://example.com/' }],
            ['a port for something else', 'audio/mpeg', { name: 'other:r1' }],
        ])('%s gets nothing in pieces', async (_, type, options) => {
            respond(type);
            const port = connect(options);
            expect(await send()).toMatchObject({ success: true, dataUrl: expect.any(String) });
            expect(port.postMessage).not.toHaveBeenCalled();
        });
    });

    describe('server audio with word times (#415)', () => {
        const { ReadableStream, TextDecoderStream } = require('node:stream/web');
        const request = {
            action: 'FETCH_TTS_AUDIO', requestId: 'w1', wantsWords: true,
            endpoint: 'http://localhost:8880/dev/captioned_speech', payload: { input: 'Hi' },
        };
        const line = (audio, ...words) => JSON.stringify({ audio: btoa(audio), audio_format: 'mp3',
            timestamps: words.map(([word, start]) => ({ word, start_time: start, end_time: start + 1 })) }) + '\n';
        const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
        const send = () => browser.runtime.onMessage.addListener.mock.calls[0][0](request, {});

        /** The answer in chunks that end anywhere, as on the network. */
        function respond(text, size = 7) {
            const bytes = new TextEncoder().encode(text);
            fetch.mockResolvedValue({ ok: true, status: 200, headers: { get: () => 'application/json' },
                body: new ReadableStream({ start(controller) {
                    for (let i = 0; i < bytes.length; i += size) {
                        controller.enqueue(Uint8Array.from(bytes.subarray(i, i + size)));
                    }
                    controller.close();
                } }) });
        }

        beforeEach(() => {
            global.TextDecoderStream = TextDecoderStream;
            jest.spyOn(console, 'error').mockImplementation(() => {});
        });
        afterEach(() => {
            delete global.TextDecoderStream;
            console.error.mockRestore();
        });

        test('passes each piece on with its words', async () => {
            respond(line('ab', ['niño', 0], ['two', 0.5]) + '\n' + line('c', ['three', 1]) + line('').trim());
            let received;
            const postMessage = jest.fn(() => setTimeout(() => received({ received: true })));
            browser.runtime.onConnect.addListener.mock.calls[0][0]({
                name: 'kokoro-clip:w1', sender: { url: 'moz-extension://uuid/overlay.html' }, postMessage,
                onMessage: { addListener: (listener) => { received = listener; } },
                onDisconnect: { addListener: jest.fn() },
            });
            expect(await send()).toMatchObject({ success: true, sentBytes: 3 });
            expect(postMessage.mock.calls).toEqual([
                [{ chunk: btoa('ab'), words: [{ word: 'niño', start: 0 }, { word: 'two', start: 0.5 }] }],
                [{ chunk: btoa('c'), words: [{ word: 'three', start: 1 }] }],
            ]);
        });

        test('gives the whole clip to a player that cannot play pieces', async () => {
            respond(line('ab', ['one', 0]) + line('c', ['two', 1]));
            expect(await send()).toEqual({
                success: true, dataUrl: expect.stringMatching(/^data:audio\/mpeg/),
                words: [{ word: 'one', start: 0 }, { word: 'two', start: 1 }],
            });
        });

        test('leaves out word times that make no sense', async () => {
            respond(JSON.stringify({ audio: btoa('a'), timestamps: [null, { word: 5, start_time: 1 }, { word: 'x' },
                { word: 'ok', start_time: 2 }] }));
            expect((await send()).words).toEqual([{ word: 'ok', start: 2 }]);
            respond(JSON.stringify({ audio: btoa('a'), timestamps: null }));
            expect((await send()).words).toEqual([]);
        });

        test.each([['no JSON', '<html>'], ['no audio', '{"detail":"x"}'], ['nothing', '']])('%s is an error', async (_, text) => {
            respond(text);
            const answer = await send();
            await settle();
            expect(answer).toMatchObject({ success: false, error: expect.any(String) });
        });
    });

    test('CANCEL_FETCH_TTS_AUDIO aborts an in-flight FETCH_TTS_AUDIO', async () => {
        const onMessageListener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        let fetchSignal;
        fetch.mockImplementation((_url, opts = {}) => new Promise((resolve, reject) => {
            fetchSignal = opts.signal;
            if (fetchSignal?.aborted) {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
                return;
            }
            fetchSignal?.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
            }, { once: true });
        }));
        const pending = onMessageListener({
            action: 'FETCH_TTS_AUDIO',
            requestId: 'tts-a-unique',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'Hung' },
        }, {});
        await Promise.resolve();
        expect(fetchSignal).toBeTruthy();
        const cancelResult = await onMessageListener({
            action: 'CANCEL_FETCH_TTS_AUDIO',
            requestId: 'tts-a-unique',
        }, {});
        expect(cancelResult).toEqual({ success: true });
        const result = await pending;
        expect(result).toMatchObject({ success: false, aborted: true });
    });

    test('concurrent FETCH_TTS_AUDIO request ids cancel independently', async () => {
        const onMessageListener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        const signals = new Map();
        fetch.mockImplementation((_url, opts = {}) => new Promise((resolve, reject) => {
            const signal = opts.signal;
            // Identify by registration order via open slots.
            const key = signals.has('a') ? 'b' : 'a';
            signals.set(key, signal);
            signal?.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
            }, { once: true });
        }));
        const pendingA = onMessageListener({
            action: 'FETCH_TTS_AUDIO',
            requestId: 'player-a-1',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'A' },
        }, {});
        await Promise.resolve();
        const pendingB = onMessageListener({
            action: 'FETCH_TTS_AUDIO',
            requestId: 'player-b-1',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'B' },
        }, {});
        await Promise.resolve();
        expect(signals.size).toBe(2);
        await onMessageListener({
            action: 'CANCEL_FETCH_TTS_AUDIO',
            requestId: 'player-a-1',
        }, {});
        const resultA = await pendingA;
        expect(resultA).toMatchObject({ success: false, aborted: true });
        expect(signals.get('b').aborted).toBe(false);
        // B still lives until its own cancel / completion.
        await onMessageListener({
            action: 'CANCEL_FETCH_TTS_AUDIO',
            requestId: 'player-b-1',
        }, {});
        await expect(pendingB).resolves.toMatchObject({
            success: false, aborted: true,
        });
    });

    test('duplicate FETCH_TTS_AUDIO requestId is rejected without overwrite', async () => {
        const onMessageListener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        fetch.mockImplementation((_url, opts = {}) => new Promise((resolve, reject) => {
            opts.signal?.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
            }, { once: true });
        }));
        const pending = onMessageListener({
            action: 'FETCH_TTS_AUDIO',
            requestId: 'shared-dup',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'First' },
        }, {});
        await Promise.resolve();
        const dup = await onMessageListener({
            action: 'FETCH_TTS_AUDIO',
            requestId: 'shared-dup',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'Second' },
        }, {});
        expect(dup).toMatchObject({ success: false, error: expect.stringMatching(/duplicate/i) });
        await onMessageListener({
            action: 'CANCEL_FETCH_TTS_AUDIO',
            requestId: 'shared-dup',
        }, {});
        await expect(pending).resolves.toMatchObject({ success: false, aborted: true });
    });

    test('FETCH_TTS_AUDIO leaves firstBodyByteMs null without a body stream', async () => {
        fetch.mockResolvedValue({
            ok: true,
            status: 200,
            headers: { get: () => 'audio/mpeg' },
            blob: async () => new Blob(['audio'], { type: 'audio/mpeg' }),
            body: null,
        });
        const onMessageListener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        const result = await onMessageListener({
            action: 'FETCH_TTS_AUDIO',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'Test' },
        }, {});
        expect(result.success).toBe(true);
        expect(result.dataUrl).toBe('data:audio/mpeg;base64,...');
        expect(result.firstBodyByteMs).toBeNull();
    });

    test('FETCH_TTS_AUDIO firstBodyByteMs stops at first chunk, not full buffer', async () => {
        jest.useFakeTimers();
        const first = Uint8Array.from([1, 2, 3, 4]);
        const rest = Uint8Array.from([5, 6, 7, 8]);
        let step = 0;
        fetch.mockResolvedValue({
            ok: true,
            status: 200,
            headers: { get: () => 'audio/mpeg' },
            body: {
                getReader() {
                    return {
                        async read() {
                            step += 1;
                            if (step === 1) {
                                // First nonempty chunk after 100ms wall delay.
                                await new Promise((resolve) => {
                                    setTimeout(resolve, 100);
                                });
                                return { done: false, value: first };
                            }
                            if (step === 2) {
                                // Remaining body arrives much later.
                                await new Promise((resolve) => {
                                    setTimeout(resolve, 400);
                                });
                                return { done: false, value: rest };
                            }
                            return { done: true, value: undefined };
                        },
                    };
                },
            },
        });
        const onMessageListener = browser.runtime.onMessage.addListener.mock.calls[0][0];
        const pending = onMessageListener({
            action: 'FETCH_TTS_AUDIO',
            endpoint: 'http://localhost:8880/v1/audio/speech',
            payload: { input: 'Chunked' },
        }, {});
        await jest.advanceTimersByTimeAsync(100);
        await jest.advanceTimersByTimeAsync(400);
        const result = await pending;
        expect(result.success).toBe(true);
        expect(Number.isFinite(result.firstBodyByteMs)).toBe(true);
        // Must reflect first-chunk time (~100ms), not full-buffer (~500ms).
        expect(result.firstBodyByteMs).toBeGreaterThanOrEqual(90);
        expect(result.firstBodyByteMs).toBeLessThan(300);
        jest.useRealTimers();
    });

    async function flushToolbarCheck() {
        await new Promise((r) => setTimeout(r, 0));
        await new Promise((r) => setTimeout(r, 0));
    }

    async function loadBackgroundWithReadyStore() {
        jest.resetModules();
        const { ModelDataStore } = require('../model-data-store.js');
        const statusSpy = jest.spyOn(ModelDataStore.prototype, 'status').mockResolvedValue({
            ready: true, storedBytes: 1, totalBytes: 1,
        });
        const bg = require('../background.js');
        await flushToolbarCheck();
        return { bg, statusSpy };
    }

    function stubToolbarSync(overrides) {
        browser.storage.sync.get.mockResolvedValue({
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ...overrides,
        });
        fetch.mockClear();
        browser.action.setIcon.mockClear();
        browser.action.setTitle.mockClear();
    }

    function lastIcon48() {
        return browser.action.setIcon.mock.calls.at(-1)[0].path[48];
    }

    function lastTitle() {
        return browser.action.setTitle.mock.calls.at(-1)[0].title;
    }

    test('ready MediaPipe does not use the server-disconnected red icon (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'mediapipe', mediaPipeVariant: 'cpu' });
        const { manifestForVariant } = require('../model-catalog.js');
        const revision = manifestForVariant('mediapipe', 'cpu').revision;
        browser.storage.local.get.mockImplementation(async (defaults = {}) => ({
            ...defaults,
            'mediapipeValidatedRevision:cpu': revision,
        }));
        const { bg, statusSpy } = await loadBackgroundWithReadyStore();
        await bg.checkApiStatus();

        expect(fetch).not.toHaveBeenCalled();
        expect(lastIcon48()).toMatch(/icon-48-green/);
        expect(lastIcon48()).not.toMatch(/red/);
        expect(lastTitle()).toMatch(/MediaPipe ready/i);
        statusSpy.mockRestore();
    });

    test('untested MediaPipe uses default icons and needs-setup title (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'mediapipe', mediaPipeVariant: 'cpu' });
        browser.storage.local.get.mockImplementation(async (defaults = {}) => ({ ...defaults }));
        const { bg, statusSpy } = await loadBackgroundWithReadyStore();
        await bg.checkApiStatus();

        expect(fetch).not.toHaveBeenCalled();
        expect(lastIcon48()).toBe('icons/icon48.png');
        expect(lastTitle()).toMatch(/test the installed model first/i);
        statusSpy.mockRestore();
    });

    test('ready ONNX paints green without FastAPI fetch (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'onnx', onnxVoiceAsset: 'voices/af.bin' });
        const { manifestForVariant } = require('../model-catalog.js');
        const revision = manifestForVariant('onnx', 'q8').revision;
        browser.storage.local.get.mockImplementation(async (defaults = {}) => ({
            ...defaults,
            'onnxValidatedRevision:q8': revision,
        }));
        const { bg, statusSpy } = await loadBackgroundWithReadyStore();
        await bg.checkApiStatus();

        expect(fetch).not.toHaveBeenCalled();
        expect(lastIcon48()).toMatch(/icon-48-green/);
        expect(lastTitle()).toMatch(/ONNX ready \(on-device\)/);
        statusSpy.mockRestore();
    });

    test('FastAPI unreachable still paints red with unreachable title (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'fastapi' });
        fetch.mockRejectedValue(new TypeError('Failed to fetch'));
        jest.resetModules();
        const bg = require('../background.js');
        await flushToolbarCheck();
        await bg.checkApiStatus();

        expect(lastIcon48()).toMatch(/icon-48-red/);
        expect(lastTitle()).toMatch(/unreachable/i);
    });

    test('FastAPI reachable paints green (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'fastapi' });
        fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ status: 'ok' }),
        });
        jest.resetModules();
        const bg = require('../background.js');
        await flushToolbarCheck();
        await bg.checkApiStatus();

        expect(lastIcon48()).toMatch(/icon-48-green/);
        expect(lastTitle()).toMatch(/reachable/i);
    });

    test('FastAPI /models-only servers still paint green (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'fastapi' });
        fetch.mockImplementation(async (url) => {
            if (String(url).includes('/test') || String(url).includes('/health')) {
                return { ok: false, json: async () => ({}) };
            }
            if (String(url).includes('/models')) {
                return { ok: true, json: async () => ({ data: [] }) };
            }
            return { ok: false, json: async () => ({}) };
        });
        jest.resetModules();
        const bg = require('../background.js');
        await flushToolbarCheck();
        await bg.checkApiStatus();
        expect(lastIcon48()).toMatch(/icon-48-green/);
        expect(lastTitle()).toMatch(/reachable/i);
    });

    test('FastAPI /models HTML 200 does not paint green (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'fastapi' });
        fetch.mockImplementation(async (url) => {
            if (String(url).includes('/test') || String(url).includes('/health')) {
                return { ok: false, json: async () => ({}) };
            }
            if (String(url).includes('/models')) {
                return {
                    ok: true,
                    json: async () => {
                        throw new SyntaxError('Unexpected token < in JSON');
                    },
                };
            }
            return { ok: false, json: async () => ({}) };
        });
        jest.resetModules();
        const bg = require('../background.js');
        await flushToolbarCheck();
        await bg.checkApiStatus();
        expect(lastIcon48()).not.toMatch(/icon-48-green/);
        expect(lastTitle()).toMatch(/unreachable|not reachable/i);
    });

    test('apiUrl change during post-probe settings read restarts (#208)', async () => {
        stubToolbarSync({
            ttsBackend: 'fastapi',
            apiUrl: 'http://127.0.0.1:8880/v1/',
        });
        fetch.mockImplementation(async (url) => {
            if (String(url).includes('9999')) {
                return { ok: false, json: async () => ({}) };
            }
            if (String(url).includes('/test')) {
                return { ok: true, json: async () => ({ status: 'ok' }) };
            }
            return { ok: false, json: async () => ({}) };
        });
        jest.resetModules();
        const bg = require('../background.js');
        await flushToolbarCheck();

        let releaseLatest;
        const latestGate = new Promise((resolve) => { releaseLatest = resolve; });
        let sawLatestGet = false;
        let currentApiUrl = 'http://127.0.0.1:8880/v1/';
        browser.storage.sync.get.mockImplementation(async (defaults = {}) => {
            const keys = Object.keys(defaults || {});
            // Post-probe read only asks for ttsBackend.
            if (keys.length === 1 && keys[0] === 'ttsBackend') {
                sawLatestGet = true;
                await latestGate;
                return { ttsBackend: 'fastapi' };
            }
            return {
                apiUrl: currentApiUrl,
                ttsBackend: 'fastapi',
                mediaPipeVariant: 'cpu',
                onnxVoiceAsset: 'voices/af.bin',
            };
        });

        const check = bg.checkApiStatus();
        for (let i = 0; i < 50 && !sawLatestGet; i++) {
            await flushToolbarCheck();
        }
        expect(sawLatestGet).toBe(true);

        browser.action.setIcon.mockClear();
        browser.action.setTitle.mockClear();
        currentApiUrl = 'http://127.0.0.1:9999/v1/';
        const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        await listener({ apiUrl: { newValue: currentApiUrl } }, 'sync');
        releaseLatest();
        await check;
        await flushToolbarCheck();
        await flushToolbarCheck();

        // No interim paint of the old endpoint's green after the URL switch.
        const paintsAfterSwitch = browser.action.setIcon.mock.calls.map(
            (call) => call[0].path[48]
        );
        expect(paintsAfterSwitch.some((path) => /icon-48-green/.test(path))).toBe(false);
        expect(lastIcon48()).not.toMatch(/icon-48-green/);
        expect(lastTitle()).toMatch(/unreachable|not reachable/i);
    });

    test('storage.local validated-revision changes refresh toolbar status (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'fastapi' });
        fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ status: 'ok' }),
        });
        jest.resetModules();
        const bg = require('../background.js');
        // Drain startup checkApiStatus so it cannot mask the listener assertion.
        await flushToolbarCheck();
        await bg.checkApiStatus();
        const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        browser.action.setIcon.mockClear();
        await listener({ 'onnxValidatedRevision:q8': { newValue: 'abc' } }, 'local');
        await flushToolbarCheck();
        expect(browser.action.setIcon).toHaveBeenCalled();
        expect(lastIcon48()).toMatch(/icon-48-green/);
    });

    test('minute alarm clears via storage backend switch lifecycle (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'fastapi' });
        fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ status: 'ok' }),
        });
        jest.resetModules();
        require('../background.js');
        await flushToolbarCheck();
        expect(browser.alarms.create).toHaveBeenCalledWith(
            'api-check',
            expect.objectContaining({ periodInMinutes: 1 })
        );
        browser.storage.sync.get.mockResolvedValue({
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'mediapipe',
            mediaPipeVariant: 'cpu',
        });
        const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        browser.alarms.clear.mockClear();
        await listener({ ttsBackend: { newValue: 'mediapipe' } }, 'sync');
        await flushToolbarCheck();
        expect(browser.alarms.clear).toHaveBeenCalledWith('api-check');
    });

    test('minute alarm is registered for FastAPI and probes (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'fastapi' });
        fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ status: 'ok' }),
        });
        jest.resetModules();
        require('../background.js');
        await flushToolbarCheck();
        expect(browser.alarms.create).toHaveBeenCalledWith(
            'api-check',
            expect.objectContaining({ periodInMinutes: 1 })
        );
        const alarmListener = browser.alarms.onAlarm.addListener.mock.calls.at(-1)[0];
        browser.action.setIcon.mockClear();
        await alarmListener({ name: 'api-check' });
        await flushToolbarCheck();
        expect(browser.action.setIcon).toHaveBeenCalled();
        expect(lastIcon48()).toMatch(/icon-48-green/);
    });

    test('out-of-order syncToolbarAlarm reads keep FastAPI alarm (#208)', async () => {
        // Repro: FastAPI→MediaPipe sync is deferred, then MediaPipe→FastAPI
        // completes first (creates alarm). Releasing the older MediaPipe result
        // must not clear the alarm that the newer FastAPI sync just registered.
        stubToolbarSync({ ttsBackend: 'fastapi' });
        fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ status: 'ok' }),
        });
        jest.resetModules();
        const bg = require('../background.js');
        await flushToolbarCheck();

        let releaseMediaPipe;
        const mediaPipeHeld = new Promise((resolve) => { releaseMediaPipe = resolve; });
        browser.storage.sync.get.mockImplementation(async () => {
            await mediaPipeHeld;
            return {
                apiUrl: 'http://127.0.0.1:8880/v1/',
                ttsBackend: 'mediapipe',
                mediaPipeVariant: 'cpu',
            };
        });
        const stale = bg.syncToolbarAlarm();

        browser.storage.sync.get.mockResolvedValue({
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'fastapi',
        });
        browser.alarms.create.mockClear();
        browser.alarms.clear.mockClear();
        await bg.syncToolbarAlarm();
        expect(browser.alarms.create).toHaveBeenCalledWith(
            'api-check',
            expect.objectContaining({ periodInMinutes: 1 })
        );

        browser.alarms.clear.mockClear();
        releaseMediaPipe();
        await stale;
        expect(browser.alarms.clear).not.toHaveBeenCalled();
    });

    test('localModelCacheEpoch storage changes refresh toolbar (#208)', async () => {
        stubToolbarSync({ ttsBackend: 'onnx', onnxVoiceAsset: 'voices/af_bella.bin' });
        const { manifestForVariant } = require('../model-catalog.js');
        const revision = manifestForVariant('onnx', 'q8').revision;
        browser.storage.local.get.mockImplementation(async (defaults = {}) => ({
            ...defaults,
            'onnxValidatedRevision:q8': revision,
        }));
        let voiceReady = true;
        jest.resetModules();
        const { ModelDataStore } = require('../model-data-store.js');
        const statusSpy = jest.spyOn(ModelDataStore.prototype, 'status')
            .mockImplementation(async (manifest) => {
                if (String(manifest?.variant || '').startsWith('voice-')) {
                    return {
                        ready: voiceReady,
                        storedBytes: voiceReady ? 1 : 0,
                        totalBytes: 1,
                    };
                }
                return { ready: true, storedBytes: 1, totalBytes: 1 };
            });
        const bg = require('../background.js');
        await flushToolbarCheck();
        await bg.checkApiStatus();
        expect(lastTitle()).toMatch(/ONNX ready/i);
        const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        voiceReady = false;
        browser.action.setIcon.mockClear();
        browser.action.setTitle.mockClear();
        await listener({ localModelCacheEpoch: { newValue: Date.now() } }, 'local');
        await flushToolbarCheck();
        expect(browser.action.setIcon).toHaveBeenCalled();
        expect(lastTitle()).toMatch(/voice not installed/i);
        statusSpy.mockRestore();
    });

    test('backend change during in-flight FastAPI probe coalesces to local status (#208)', async () => {
        const { manifestForVariant } = require('../model-catalog.js');
        const revision = manifestForVariant('mediapipe', 'cpu').revision;
        let resolveFetch;
        const fetchGate = new Promise((resolve) => { resolveFetch = resolve; });

        browser.storage.sync.get.mockResolvedValue({
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'fastapi',
            mediaPipeVariant: 'cpu',
            onnxVoiceAsset: 'voices/af.bin',
        });
        browser.storage.local.get.mockImplementation(async (defaults = {}) => ({
            ...defaults,
            'mediapipeValidatedRevision:cpu': revision,
        }));
        fetch.mockImplementation(() => fetchGate.then(() => ({
            ok: false,
            json: async () => ({}),
        })));

        jest.resetModules();
        const { ModelDataStore } = require('../model-data-store.js');
        const statusSpy = jest.spyOn(ModelDataStore.prototype, 'status').mockResolvedValue({
            ready: true, storedBytes: 1, totalBytes: 1,
        });
        const bg = require('../background.js');
        await flushToolbarCheck();

        // Start a FastAPI probe that stays pending on fetch.
        const first = bg.checkApiStatus();
        await flushToolbarCheck();

        // Switch to MediaPipe while FastAPI is still in flight.
        browser.storage.sync.get.mockResolvedValue({
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'mediapipe',
            mediaPipeVariant: 'cpu',
            onnxVoiceAsset: 'voices/af.bin',
        });
        const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        browser.action.setIcon.mockClear();
        browser.action.setTitle.mockClear();
        const statusCallsBeforeSwitch = statusSpy.mock.calls.length;
        await listener({ ttsBackend: { newValue: 'mediapipe' } }, 'sync');
        // Listener marks a pending coalesce while FastAPI fetch is still gated —
        // local ModelDataStore.status must not run until the in-flight probe ends.
        expect(statusSpy.mock.calls.length).toBe(statusCallsBeforeSwitch);

        // Complete the stale FastAPI fetch; coalesce must re-run for MediaPipe.
        resolveFetch();
        await first;
        await flushToolbarCheck();
        await flushToolbarCheck();

        expect(statusSpy.mock.calls.length).toBeGreaterThan(statusCallsBeforeSwitch);
        expect(lastIcon48()).toMatch(/icon-48-green/);
        expect(lastIcon48()).not.toMatch(/red/);
        expect(lastTitle()).toMatch(/MediaPipe ready/i);
        statusSpy.mockRestore();
    });

    test('late FastAPI /models success does not overwrite local toolbar (#208)', async () => {
        let resolveModels;
        const modelsGate = new Promise((resolve) => { resolveModels = resolve; });
        browser.storage.sync.get.mockResolvedValue({
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'fastapi',
            mediaPipeVariant: 'cpu',
            voice: 'af_sarah',
            mode: 'stream',
            normalizationOptions: {},
        });
        fetch.mockImplementation((url) => {
            if (String(url).includes('/models')) {
                return modelsGate.then(() => ({
                    ok: true,
                    json: async () => ({ data: [] }),
                }));
            }
            return Promise.resolve({
                ok: true,
                json: async () => ({ status: 'ok' }),
            });
        });
        jest.resetModules();
        const { ModelDataStore } = require('../model-data-store.js');
        const statusSpy = jest.spyOn(ModelDataStore.prototype, 'status').mockResolvedValue({
            ready: false, storedBytes: 0, totalBytes: 1,
        });
        require('../background.js');
        await flushToolbarCheck();

        const onClicked = browser.contextMenus.onClicked.addListener.mock.calls.at(-1)[0];
        const pendingAction = onClicked(
            { menuItemId: 'send-to-kokoro', selectionText: 'Hello mid-switch' },
            { id: 55, title: 'Page' }
        );
        await flushToolbarCheck();

        // Switch to unready MediaPipe while /models is still in flight.
        browser.storage.sync.get.mockResolvedValue({
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'mediapipe',
            mediaPipeVariant: 'cpu',
            voice: 'af_sarah',
            mode: 'stream',
            normalizationOptions: {},
        });
        const storageListener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        await storageListener({ ttsBackend: { newValue: 'mediapipe' } }, 'sync');
        await flushToolbarCheck();

        browser.action.setIcon.mockClear();
        browser.action.setTitle.mockClear();
        resolveModels();
        await pendingAction;
        await flushToolbarCheck();
        await flushToolbarCheck();

        expect(lastIcon48()).not.toMatch(/green/);
        expect(lastTitle()).toMatch(/model not installed|MediaPipe/i);
        expect(lastTitle()).not.toMatch(/server reachable/i);
        statusSpy.mockRestore();
    });
});
