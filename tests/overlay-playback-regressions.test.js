/**
 * @jest-environment jsdom
 */
/** The real player, audio manager and text processor over a fake server. */
import fs from 'node:fs';
import path from 'node:path';

const html = fs.readFileSync(path.join(__dirname, '../overlay.html'), 'utf8');
const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0));
};
const article = (title, ...sentences) => ({
    pendingTitle: title,
    pendingText: sentences.join(' '),
    pendingContent: [{ type: 'text', content: sentences.join(' ') }],
    pendingVoice: 'af_sarah',
    pendingApiUrl: 'http://localhost:8880/v1/',
    pendingTtsBackend: 'fastapi',
});

describe('overlay playback with the real audio manager', () => {
    let local;
    let waiting; // the text that the background script or the reader has for the player
    let sync;
    let requests;
    let cancelled;
    let hear; // runtime.onMessage listeners
    let starts; // how often the player said that it has started
    let holdSynthesis;
    let failSynthesis;
    let audio;
    let listeners;
    let mediaKeys;
    const button = id => document.getElementById(id);
    const status = () => button('status').textContent;
    const fetched = text => requests.filter(request => request.text === text);

    async function finish(text) {
        for (const request of fetched(text)) request.resolve();
        await flush();
    }

    function end() {
        audio.isPaused = true;
        audio.dispatchEvent(new Event('ended'));
        return new Promise(resolve => setTimeout(resolve, 70)).then(flush);
    }

    beforeEach(() => {
        jest.resetModules();
        local = {};
        waiting = {};
        sync = {};
        requests = [];
        cancelled = [];
        hear = [];
        starts = 0;
        holdSynthesis = false;
        failSynthesis = false;
        const pick = store => async keys => Object.fromEntries(
            keys.filter(key => key in store).map(key => [key, store[key]]));
        global.browser = {
            storage: {
                local: { get: jest.fn(async keys => pick(local)(keys)), set: jest.fn() },
                sync: { get: jest.fn(async keys => pick(sync)(keys)) },
                onChanged: { addListener: jest.fn() },
            },
            downloads: { download: jest.fn(async () => 1), cancel: jest.fn(async () => {}) },
            runtime: {
                onMessage: { addListener: jest.fn(listener => hear.push(listener)) },
                sendMessage: jest.fn(message => {
                    if (message.action === 'PLAYER_STARTED') {
                        starts++;
                        return Promise.resolve();
                    }
                    if (message.action === 'TAKE_READING') return Promise.resolve({ ...waiting });
                    if (message.action !== 'FETCH_TTS_AUDIO') {
                        cancelled.push(message.requestId);
                        return Promise.resolve();
                    }
                    if (failSynthesis) return Promise.reject(new Error('Server stopped'));
                    return new Promise(resolve => {
                        const text = message.payload.input;
                        const request = {
                            id: message.requestId, text,
                            resolve: () => resolve({
                                success: true, dataUrl: 'data:audio/mpeg;base64,' + btoa(text),
                            }),
                        };
                        requests.push(request);
                        if (!holdSynthesis) request.resolve();
                    });
                }),
            },
        };
        URL.createObjectURL = jest.fn(() => 'blob:clip');
        URL.revokeObjectURL = jest.fn();
        Element.prototype.scrollIntoView = jest.fn();
        window.focus = jest.fn();
        mediaKeys = {};
        Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: {
            setActionHandler: jest.fn((action, handler) => {
                if (action === 'stop') throw new TypeError('Unknown action');
                mediaKeys[action] = handler;
            }),
        } });
        window.MediaMetadata = function (metadata) { Object.assign(this, metadata); };
        window.DOMPurify = require('dompurify');
        document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)[1];
        document.body.querySelectorAll('script').forEach(script => script.remove());
        audio = document.querySelector('audio');
        audio.isPaused = true;
        Object.defineProperty(audio, 'paused', { get: () => audio.isPaused });
        audio.play = jest.fn(async () => {
            audio.isPaused = false;
            audio.dispatchEvent(new Event('play'));
        });
        audio.pause = jest.fn(() => {
            if (audio.isPaused) return;
            audio.isPaused = true;
            audio.dispatchEvent(new Event('pause'));
        });
        audio.load = jest.fn();
        listeners = [];
    });

    afterEach(() => {
        for (const args of listeners) window.removeEventListener(...args);
        window.history.replaceState({}, '', window.location.pathname);
    });

    /** As the reader does it, with a place to start at. */
    async function openInReader(data) {
        window.history.replaceState({}, '', '?waitForData=true&readerSessionId=tab');
        await open({});
        await sendChapter({ pendingReaderReloadRevision: 1, ...data });
    }

    /** The reader sends the chapter; what it does not change is as before. */
    async function sendChapter(data) {
        Object.assign(waiting, data);
        window.dispatchEvent(new MessageEvent('message', {
            source: window.parent, origin: window.location.origin,
            data: { type: 'KOKORO_READER_RELOAD', snapshot: {
                ...waiting, pendingReaderSessionId: 'tab',
            } },
        }));
        await flush();
    }

    /** The page has another text for the player. */
    async function reload(data = {}) {
        Object.assign(waiting, data);
        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'RELOAD_DATA', readingId: 'next' },
        }));
        await flush();
    }

    async function open(data) {
        Object.assign(waiting, data);
        if (!window.location.search) window.history.replaceState({}, '', '?reading=first');
        const add = window.addEventListener;
        window.addEventListener = function (...args) {
            listeners.push(args);
            return add.apply(this, args);
        };
        try {
            require('../overlay.js');
        } finally {
            window.addEventListener = add;
        }
        await flush();
    }

    test('Pause while the next sentence is generated pauses, and Play continues with it (#257)', async () => {
        holdSynthesis = true;
        await open(article('Story', 'Sentence one is here.', 'Sentence two is here.',
            'Sentence three is here.'));
        await finish('Sentence one is here.');
        const first = audio.getAttribute('src');
        expect(audio.play).toHaveBeenCalledTimes(1);

        await end();
        expect(status()).toBe('Playing sentence 2/3');
        button('playPause').click();
        expect(button('playPause').textContent).toBe('Play');
        await finish('Sentence two is here.');
        expect(audio.play).toHaveBeenCalledTimes(1);
        expect(audio.getAttribute('src')).not.toBe(first);

        button('playPause').click();
        await flush();
        expect(audio.play).toHaveBeenCalledTimes(2);
        expect(status()).toBe('Playing sentence 2/3');
        expect(fetched('Sentence two is here.')).toHaveLength(1);
    });

    describe('pauses after headings and paragraphs (#413)', () => {
        const story = (structurePauses, more = {}) => ({
            ...article('Story'),
            pendingText: 'All of it',
            pendingContent: [
                { type: 'h2', content: 'A heading' },
                { type: 'text', content: 'Sentence one is here. Sentence two is here.' },
                { type: 'text', content: 'Sentence three is here.' },
            ],
            structurePauses, ...more,
        });
        /** Ends the sentence, and returns the milliseconds until the next one is on. */
        async function gap() {
            const before = status();
            const start = performance.now();
            audio.isPaused = true;
            audio.dispatchEvent(new Event('ended'));
            while (status() === before && performance.now() - start < 1500) {
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            const time = performance.now() - start;
            await flush();
            return time;
        }
        const wait = time => new Promise(resolve => setTimeout(resolve, time));

        test.each([
            [undefined, 1, [50, 50, 50]], ['off', 1, [50, 50, 50]], ['short', 1, [600, 50, 300]],
            ['long', 2, [600, 50, 300]],
        ])('setting %s at speed %s', async (setting, speed, expected) => {
            await open(story(setting, { defaultSpeed: String(speed.toFixed(1)) }));
            for (const time of expected) {
                const measured = await gap();
                expect(measured).toBeGreaterThanOrEqual(time - 5);
                expect(measured).toBeLessThan(time + 120);
            }
            expect(status()).toBe('Playing sentence 4/4');
        });

        test('Pause in the gap waits, and Play goes on with the next sentence', async () => {
            await open(story('short'));
            audio.dispatchEvent(new Event('ended'));
            await wait(100);
            button('playPause').click();
            await wait(700);
            expect(audio.play).toHaveBeenCalledTimes(1);
            expect(button('playPause').textContent).toBe('Play');
            button('playPause').click();
            await flush();
            expect(audio.play).toHaveBeenCalledTimes(2);
            expect(status()).toBe('Playing sentence 2/4');
        });

        test('Next in the gap goes on at once, and only one sentence', async () => {
            await open(story('short'));
            audio.isPaused = true;
            audio.dispatchEvent(new Event('ended'));
            await wait(50);
            button('seekFwd').click();
            await flush();
            expect(status()).toBe('Playing sentence 2/4');
            await wait(700);
            expect(status()).toBe('Playing sentence 2/4');
            expect(audio.play).toHaveBeenCalledTimes(2);
        });

        test('the next chapter comes after the pause, also when it was interrupted', async () => {
            const post = jest.spyOn(window.parent, 'postMessage');
            const asked = () => post.mock.calls
                .filter(([message]) => message.type === 'KOKORO_READER_CHAPTER_ENDED').length;
            await openInReader({
                ...story('short'), pendingContent: [{ type: 'text', content: 'The only sentence.' }],
                pendingAutoplay: true, pendingContinuousReader: true,
            });
            const end = async () => {
                audio.isPaused = true;
                audio.dispatchEvent(new Event('ended'));
                await wait(100);
            };
            await end();
            button('playPause').click(); // Pause
            await wait(300);
            expect(asked()).toBe(0);
            button('playPause').click(); // Play
            await flush();
            expect(asked()).toBe(1);
            post.mockRestore();
        });
    });

    test('the time left follows the pace of the voice, the speed and the text (#414)', async () => {
        const timeLeft = () => button('timeEstimate').textContent;
        const long = (letter) => `${letter.repeat(8)} `.repeat(100).trim() + '.'; // 900 characters
        Object.defineProperty(audio, 'duration', { configurable: true, get: () => 120 });
        await open(article('Story', long('A'), long('B'), long('C')));
        expect(timeLeft()).toBe('about 3 min left'); // 2700 characters at the typical pace
        const requested = requests.length;

        button('speed').value = '2.0';
        button('speed').dispatchEvent(new Event('change'));
        expect(timeLeft()).toBe('about 2 min left');
        button('speed').value = '1.0';
        button('speed').dispatchEvent(new Event('change'));
        expect(requests).toHaveLength(requested); // nothing is requested for the estimate

        await end();
        expect(status()).toBe('Playing sentence 2/3');
        expect(timeLeft()).toBe('about 4 min left'); // the voice needed 120 s for the first 900
        await end();
        expect(timeLeft()).toBe('about 2 min left');
        await end();
        expect(status()).toBe('Done');
        expect(timeLeft()).toBe('');

        // Another voice starts again with the typical pace.
        await reload({ ...article('Next', long('A'), long('B'), long('C')), pendingVoice: 'am_adam' });
        expect(timeLeft()).toBe('about 3 min left');
        expect(button('timeEstimate').closest('[aria-live], [role=status]')).toBeNull();
    });

    test('Play after the reader was closed during a gap speaks the pending sentence (#257)', async () => {
        holdSynthesis = true;
        await open(article('Story', 'Sentence one is here.', 'Sentence two is here.',
            'Sentence three is here.'));
        await finish('Sentence one is here.');
        const first = audio.getAttribute('src');
        await end();
        window.dispatchEvent(new MessageEvent('message', {
            data: 'PAUSE_KOKORO_PLAYER', source: window.parent, origin: window.location.origin,
        }));
        await finish('Sentence two is here.');
        expect(audio.getAttribute('src')).toBe(first);

        button('playPause').click();
        await flush();
        expect(audio.getAttribute('src')).not.toBe(first);
        expect(status()).toBe('Playing sentence 2/3');
        expect(audio.play).toHaveBeenCalledTimes(2);
    });

    test('Play after the end repeats the last sentence with one click', async () => {
        await open(article('Story', 'Only one sentence here.'));
        button('seekFwd').click(); // no next sentence: keeps playing
        expect(button('playPause').textContent).toBe('Pause');
        expect(audio.paused).toBe(false);
        await end();
        expect(status()).toBe('Done');
        expect(button('playPause').textContent).toBe('Play');
        button('playPause').click();
        await flush();
        expect(audio.play).toHaveBeenCalledTimes(2);
        expect(button('playPause').textContent).toBe('Pause');
    });

    test('Next while the last sentence is generated does not end playback', async () => {
        holdSynthesis = true;
        await open(article('Story', 'Sentence one is here.', 'Sentence two is here.'));
        await finish('Sentence one is here.');
        await end();
        button('seekFwd').click();
        expect(status()).toBe('Playing sentence 2/2');
        expect(button('playPause').textContent).toBe('Pause');
        await finish('Sentence two is here.');
        expect(audio.paused).toBe(false);
        button('playPause').click();
        expect(audio.paused).toBe(true);
    });

    test('Pause works at once when a media key restarted the finished text', async () => {
        await open(article('Story', 'Only one sentence here.'));
        await end();
        expect(status()).toBe('Done');
        await audio.play();
        button('playPause').click();
        expect(audio.paused).toBe(true);
        expect(button('playPause').textContent).toBe('Play');
    });

    describe('sleep timer (#204)', () => {
        const setSleep = value => {
            button('sleepTimer').value = value;
            button('sleepTimer').dispatchEvent(new Event('change'));
        };
        const expectAsleep = () => {
            expect(audio.paused).toBe(true);
            expect(button('playPause').textContent).toBe('Play');
            expect(button('sleepTimer').value).toBe('off');
        };

        test('pauses after the chosen time, also while a sentence is generated', async () => {
            holdSynthesis = true;
            await open(article('Story', 'Sentence one is here.', 'Sentence two is here.'));
            await finish('Sentence one is here.');
            setSleep('5');
            expect(button('sleepRemaining').textContent).toBe('5:00 left');
            await end();
            const later = Date.now() + 300_000;
            const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
            await new Promise(resolve => setTimeout(resolve, 1100));
            clock.mockRestore();
            expect(button('sleepRemaining').textContent).toBe('Paused by timer');
            await finish('Sentence two is here.');
            expectAsleep();

            button('playPause').click();
            await flush();
            expect(status()).toBe('Playing sentence 2/2');
            expect(audio.paused).toBe(false);
            expect(button('sleepRemaining').textContent).toBe('');
        });

        test('stops at the end of the sentence and continues with the next', async () => {
            await open(article('Story', 'Sentence one is here.', 'Sentence two is here.'));
            setSleep('sentence');
            await end();
            expectAsleep();
            expect(audio.play).toHaveBeenCalledTimes(1);
            button('playPause').click();
            await flush();
            expect(status()).toBe('Playing sentence 2/2');
            expect(audio.paused).toBe(false);
        });

        test('another article on the page cancels the timer', async () => {
            await open(article('Story', 'Sentence one is here.'));
            expect(button('sleepTimer').querySelector('[value="chapter"]')).toBeNull();
            setSleep('30');
            await reload();
            expect(button('sleepTimer').value).toBe('off');
            expect(button('sleepRemaining').textContent).toBe('');
            expect(audio.paused).toBe(false);
        });
    });

    test('another document in the reader cancels the timer, another chapter does not (#204)', async () => {
        window.history.replaceState({}, '', '?waitForData=true&readerSessionId=tab');
        try {
            await open({});
            const openChapter = async (revision, documentGeneration) => {
                window.dispatchEvent(new MessageEvent('message', {
                    source: window.parent, origin: window.location.origin,
                    data: { type: 'KOKORO_READER_RELOAD', snapshot: {
                        ...article('Chapter', 'Chapter text ' + revision + '.'),
                        pendingReaderSessionId: 'tab',
                        pendingReaderReloadRevision: revision,
                        pendingDocumentGeneration: documentGeneration,
                    } },
                }));
                await flush();
                expect(button('text-display').textContent).toContain('text ' + revision);
            };
            await openChapter(1, 1);
            button('sleepTimer').value = '30';
            button('sleepTimer').dispatchEvent(new Event('change'));
            await openChapter(2, 1);
            expect(button('sleepTimer').value).toBe('30');
            await openChapter(3, 2);
            expect(button('sleepTimer').value).toBe('off');
            expect(audio.paused).toBe(false);
        } finally {
            window.history.replaceState({}, '', window.location.pathname);
        }
    });

    describe('media keys (#204)', () => {
        test('control playback, and repeated presses do nothing more', async () => {
            await open(article('Story', 'Sentence one is here.', 'Sentence two is here.'));
            const session = navigator.mediaSession;
            expect(session.metadata.title).toBe('Story');
            expect(session.playbackState).toBe('playing');
            mediaKeys.play();
            expect(audio.paused).toBe(false);
            mediaKeys.pause();
            mediaKeys.pause();
            expect(audio.paused).toBe(true);
            expect(session.playbackState).toBe('paused');
            mediaKeys.play();
            await flush();
            expect(audio.paused).toBe(false);
            mediaKeys.nexttrack();
            await flush();
            expect(status()).toBe('Playing sentence 2/2');
            mediaKeys.previoustrack();
            await flush();
            expect(status()).toBe('Playing sentence 1/2');
        });

        test('the player works in a browser without the API', async () => {
            Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: undefined });
            await open(article('Story', 'Sentence one is here.'));
            expect(audio.paused).toBe(false);
        });
    });

    /** What the first listener that answers says. */
    const tell = message => hear.map(listener => listener(message))
        .find(answer => answer !== undefined);
    const command = (name, expiresAt = Date.now() + 1000) =>
        tell({ action: 'PLAYER_COMMAND', command: name, expiresAt });

    describe('one active player (#207)', () => {
        const story = article('Story', 'Sentence one is here.', 'Sentence two is here.');

        test('says once that it has started, and pauses when another one does', async () => {
            await open(story);
            button('seekFwd').click();
            button('playPause').click();
            button('playPause').click();
            await flush();
            expect(starts).toBe(1);
            tell({ action: 'PLAYER_REPLACED' });
            expect(audio.paused).toBe(true);
            expect(button('playPause').textContent).toBe('Play');
            button('playPause').click();
            expect(starts).toBe(2);
        });

        test('says it again at the next start if nobody could be told', async () => {
            const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
            const send = browser.runtime.sendMessage;
            browser.runtime.sendMessage = jest.fn(message => (message.action === 'PLAYER_STARTED'
                ? Promise.reject(new Error('no background')) : send(message)));
            await open(story);
            expect(audio.paused).toBe(false);
            browser.runtime.sendMessage = send;
            button('playPause').click();
            button('playPause').click();
            expect(starts).toBe(1);
            warn.mockRestore();
        });

        test('a sentence that is still being generated stays silent once replaced', async () => {
            holdSynthesis = true;
            await open(story);
            tell({ action: 'PLAYER_REPLACED' });
            await finish('Sentence one is here.');
            expect(audio.play).not.toHaveBeenCalled();
        });

        test('takes shortcuts while it is the active one, also when paused', async () => {
            await open(story);
            button('playPause').click();
            expect(await command('NAV_NEXT')).toBe(true);
            await flush();
            expect(status()).toBe('Playing sentence 2/2');
            expect(await command('NAV_PREV')).toBe(true);
            await flush();
            expect(status()).toBe('Playing sentence 1/2');
            expect(audio.paused).toBe(true);
            tell({ action: 'PLAYER_REPLACED' });
            expect(await command('NAV_NEXT')).toBe(false);
        });

        test('ignores a shortcut that comes late, as after a freeze of its tab', async () => {
            await open(story);
            expect(await command('NAV_NEXT', Date.now() - 1)).toBe(false);
            await flush();
            expect(status()).toBe('Playing sentence 1/2');
        });

        test('Close Overlay closes a webpage player, not the one in the reader', async () => {
            const post = jest.spyOn(window, 'postMessage').mockImplementation(() => {});
            await open(story);
            expect(await command('CLOSE')).toBe(true);
            expect(post).toHaveBeenCalledWith('CLOSE_KOKORO_PLAYER', '*');
            expect(await command('NAV_NEXT')).toBe(false);
            post.mockClear();
            button('playPause').click();
            window.history.replaceState({}, '', '?waitForData=true&readerSessionId=tab');
            expect(await command('CLOSE')).toBe(false);
            expect(post).not.toHaveBeenCalledWith('CLOSE_KOKORO_PLAYER', expect.anything());
            window.history.replaceState({}, '', window.location.pathname);
            post.mockRestore();
        });
    });

    describe('where to start (#196)', () => {
        const chapter = {
            ...article('Chapter'),
            pendingText: 'Chapter',
            pendingContent: [
                'First one here. First two here.',
                'Second one here. Second two here. Second three here.',
                'Third one here.',
            ].map(content => ({ type: 'text', content })),
        };
        const highlighted = () => document.querySelector('.highlight').textContent.trim();
        const progress = () => window.postMessage.mock.calls.map(([message]) => message)
            .filter(message => message.type === 'KOKORO_READING_PROGRESS')
            .map(({ blockIndex, sentenceIndex }) => [blockIndex, sentenceIndex]);

        beforeEach(() => {
            jest.spyOn(window, 'postMessage').mockImplementation(() => {});
        });

        afterEach(() => window.postMessage.mockRestore());

        test.each([
            ['the saved sentence', 1, 1, 'Second two here.', [1, 1]],
            ['the last sentence of a block that has fewer now', 1, 9, 'Second three here.', [1, 2]],
            ['the first one when no sentence was saved', 1, undefined, 'Second one here.', [1, 0]],
        ])('the reader starts at %s', async (_name, block, sentence, text, reported) => {
            await openInReader({
                ...chapter, pendingStartIndex: block, pendingStartSentence: sentence,
            });
            expect(highlighted()).toBe(text);
            expect(progress()).toEqual([reported]);
        });

        test('a webpage starts at its beginning, wherever the reader was', async () => {
            Object.assign(local, {
                pendingStartIndex: 1, pendingStartSentence: 1, pendingChapterStarts: [2],
            });
            await open(chapter);
            expect(highlighted()).toBe('First one here.');
        });
    });

    describe('a window of its own (#207)', () => {
        const story = article('Story', 'Sentence one is here.', 'Sentence two is here.');
        const posted = () => window.postMessage.mock.calls.map(([message]) => message);
        const sentenceOne = { blockIndex: 0, sentence: 0, text: 'Sentence one is here.' };
        const session = {
            data: story, position: 2.5, place: { blockIndex: 0, sentence: 1, text: 'Sentence two is here.' }, isPlaying: true, speed: '1.5', volume: 0.4,
            sleep: ['off', null], readingSkippedText: false, isActive: true,
        };
        let answerMove;
        let moves;
        let movedTo;
        let returned; // sessions that wait for a player in a page
        let goTo;

        beforeEach(() => {
            jest.spyOn(window, 'postMessage').mockImplementation(() => {});
            jest.spyOn(console, 'warn').mockImplementation(() => {});
            Object.defineProperty(audio, 'currentTime', { value: 0, writable: true });
            moves = [];
            returned = {};
            const synthesize = browser.runtime.sendMessage;
            browser.runtime.sendMessage = jest.fn(message => {
                if (message.action === 'TAKE_RETURNED_SESSION') {
                    const taken = returned[message.id] || null;
                    delete returned[message.id];
                    return Promise.resolve(taken);
                }
                if (message.action === 'GO_TO_SOURCE_PAGE') return goTo(message.source);
                if (!/^MOVE_PLAYER_TO_/.test(message.action)) return synthesize(message);
                moves.push(message.session);
                if (message.action === 'MOVE_PLAYER_TO_PAGE') movedTo = message.source;
                return new Promise((resolve, reject) => { answerMove = { resolve, reject }; });
            });
        });

        afterEach(() => {
            jest.restoreAllMocks();
            window.history.replaceState({}, '', window.location.pathname);
        });

        async function openWindow(saved) {
            const waiting = { 'playerWindow:abc': saved };
            browser.storage.session = {
                get: jest.fn(async key => (waiting[key] ? { [key]: waiting[key] } : {})),
                remove: jest.fn(async key => { delete waiting[key]; }),
            };
            window.history.replaceState({}, '', '?windowSession=abc');
            await open(article('Another page', 'Something else entirely.'));
            return waiting;
        }

        test('the page falls silent first, hands everything over, and closes its player', async () => {
            await open(story);
            button('seekFwd').click();
            await flush();
            audio.currentTime = 2.5;
            button('volumeControl').value = '0.4';
            button('volumeControl').dispatchEvent(new Event('input'));
            button('speed').value = '1.5';
            button('sleepTimer').value = '15';
            button('sleepTimer').dispatchEvent(new Event('change'));
            expect(button('moveToWindow').hidden).toBe(false);
            button('moveToWindow').click();
            expect(audio.paused).toBe(true);
            expect(moves).toEqual([{ ...session, sleep: ['15', expect.any(Number)],
                data: expect.objectContaining({ pendingTitle: 'Story' }) }]);
            expect(posted()).not.toContain('CLOSE_KOKORO_PLAYER');
            answerMove.resolve({ success: true });
            await flush();
            expect(posted()).toContain('CLOSE_KOKORO_PLAYER');
            expect(audio.paused).toBe(true);
        });

        test.each([
            ['is refused', () => answerMove.resolve({ success: false })],
            ['fails', () => answerMove.reject(new Error('no background'))],
        ])('the page can go on when the window %s', async (_, answer) => {
            await open(story);
            button('moveToWindow').click();
            answer();
            await flush();
            expect(status()).toBe('The window did not open. Press Play to go on here.');
            expect(posted()).not.toContain('CLOSE_KOKORO_PLAYER');
            expect(audio.paused).toBe(true);
            button('playPause').click();
            await flush();
            expect(audio.paused).toBe(false);
            expect(status()).toBe('Playing sentence 1/2');
        });

        test('a sentence that is still being generated does not start in the page', async () => {
            holdSynthesis = true;
            await open(story);
            button('moveToWindow').click();
            await finish('Sentence one is here.');
            expect(audio.play).not.toHaveBeenCalled();
            expect(moves[0]).toMatchObject({ place: sentenceOne, position: 0, isPlaying: true });
        });

        test('another reading that the page starts meanwhile is not closed', async () => {
            await open(story);
            button('moveToWindow').click();
            await reload();
            answerMove.resolve({ success: true });
            await flush();
            expect(posted()).not.toContain('CLOSE_KOKORO_PLAYER');
        });

        test('the window goes on from the same place with the same settings', async () => {
            const waiting = await openWindow({ ...session, sleep: ['15', Date.now() + 60_000] });
            expect(waiting).toEqual({});
            expect(button('text-display').textContent).toContain('Sentence one');
            expect(status()).toBe('Playing sentence 2/2');
            expect(audio.paused).toBe(false);
            expect(audio.currentTime).toBe(2.5);
            expect(audio.volume).toBe(0.4);
            expect(audio.playbackRate).toBe(1.5);
            expect(button('speed').value).toBe('1.5');
            expect(button('sleepTimer').value).toBe('15');
            expect(button('sleepRemaining').textContent).toBe('1:00 left');
            expect(document.title).toBe('Story');
            // It is not known where this reading came from.
            expect(button('moveToWindow').hidden).toBe(true);
            expect(button('goToPage').hidden).toBe(true);
            expect(posted()).toEqual([]);
        });

        describe('keeps the text when the skip settings have changed (#378)', () => {
            const link = 'https://example.com/a';
            const mixed = {
                ...article('Mixed', 'x'),
                pendingContent: ['Sentence one is here. Sentence two is here.', link, link,
                    'Sentence three is here. Sentence four is here.', link].map(content => ({ type: 'text', content })),
            };

            async function arrive(skipRules, blockIndex, sentence, text) {
                sync.skipRules = skipRules;
                await openWindow({ ...session, data: mixed, place: { blockIndex, sentence, text } });
                return [document.querySelector('.sentence.highlight')?.textContent.trim(), status(), audio.currentTime];
            }

            test.each([
                ['links are read', {}, [3, 1, 'Sentence four is here.'],
                    ['Sentence four is here.', 'Playing sentence 6/7', 2.5]],
                ['links are skipped', { links: true }, [3, 1, 'Sentence four is here.'],
                    ['Sentence four is here.', 'Playing sentence 4/4', 2.5]],
                ['the current link is skipped', { links: true }, [1, 0, link],
                    ['Sentence three is here.', 'Playing sentence 3/4', 0]],
            ])('%s in the new player', async (_name, skipRules, place, expected) => {
                expect(await arrive(skipRules, ...place)).toEqual(expected);
                expect(audio.paused).toBe(false);
            });

            test('nothing is left to read', async () => {
                await arrive({ links: true }, 4, 0, link);
                expect(status()).toBe('Your skip settings leave nothing to read here.');
                expect(audio.play).not.toHaveBeenCalled();
                expect(button('playPause').textContent).toBe('Play');
            });
        });

        test('the window plays from the middle only once the whole clip is there', async () => {
            const { AudioManager } = require('../audio-manager.js');
            const playEarly = jest.spyOn(AudioManager.prototype, 'getPlayback');
            await openWindow(session);
            expect(playEarly).not.toHaveBeenCalled();
            button('seekBack').click();
            await flush();
            expect(playEarly).toHaveBeenCalledWith(0);
        });

        test('Play while the sentence loads keeps the position, Next does not', async () => {
            holdSynthesis = true;
            await openWindow({ ...session, place: sentenceOne, isPlaying: false });
            button('playPause').click();
            await finish('Sentence one is here.');
            expect(audio.currentTime).toBe(2.5);
            expect(audio.paused).toBe(false);
            audio.currentTime = 0; // the browser does this with a new source
            button('seekFwd').click();
            await finish('Sentence two is here.');
            expect(status()).toBe('Playing sentence 2/2');
            expect(audio.currentTime).toBe(0);
        });

        test('a paused reading arrives paused, and Close closes the window', async () => {
            await openWindow({ ...session, isPlaying: false });
            expect(audio.play).not.toHaveBeenCalled();
            button('playPause').click();
            await flush();
            expect(audio.currentTime).toBe(2.5);
            expect(audio.paused).toBe(false);
            const close = jest.spyOn(window, 'close').mockImplementation(() => {});
            button('close').click();
            expect(close).toHaveBeenCalledTimes(1);
        });

        test('the window becomes the active player, also while paused, if the page was it', async () => {
            await openWindow({ ...session, isPlaying: false });
            expect(starts).toBe(1);
        });

        test('a window that was not the active player pauses no other one', async () => {
            await openWindow({ ...session, isPlaying: false, isActive: false });
            expect(starts).toBe(0);
        });

        test('Close Overlay in the window closes it', async () => {
            await openWindow(session);
            const close = jest.spyOn(window, 'close').mockImplementation(() => {});
            expect(await tell({ action: 'CHECK_PLAYER_ACTIVE' })).toEqual({ active: true });
            await tell({ action: 'REMOVE_PLAYER' });
            expect(close).toHaveBeenCalledTimes(1);
        });

        describe('back to the page', () => {
            const source = { url: 'https://news.example/a', loadedAt: 11, tabId: 3 };

            async function openInPage(saved) {
                returned.abc = saved;
                window.history.replaceState({}, '', '?returnedSession=abc');
                await open(article('Another page', 'Something else entirely.'));
            }

            test('the window falls silent first, hands everything over, and closes', async () => {
                await openWindow({ ...session, source });
                const close = jest.spyOn(window, 'close').mockImplementation(() => {});
                expect(button('moveToWindow').hidden).toBe(false);
                expect(button('moveToWindow').getAttribute('aria-label'))
                    .toBe('Move the player back into the page');
                button('moveToWindow').click();
                expect(audio.paused).toBe(true);
                expect(moves).toEqual([{ ...session,
                    data: expect.objectContaining({ pendingTitle: 'Story' }) }]);
                expect(movedTo).toEqual(source);
                expect(close).not.toHaveBeenCalled();
                answerMove.resolve({ success: true });
                await flush();
                expect(close).toHaveBeenCalledTimes(1);
            });

            test.each([
                [{ reason: 'gone' }, 'The page is not open any more. "Go to page" opens it again.'],
                [{ reason: 'busy' }, 'The page has another player. Close that one first.'],
                [{}, 'The player could not move.'],
            ])('the window can go on after %j', async (answer, message) => {
                await openWindow({ ...session, source });
                const close = jest.spyOn(window, 'close').mockImplementation(() => {});
                button('moveToWindow').click();
                answerMove.resolve({ success: false, ...answer });
                await flush();
                expect(status()).toBe(message + ' Press Play to go on here.');
                expect(close).not.toHaveBeenCalled();
                button('playPause').click();
                await flush();
                expect(audio.paused).toBe(false);
            });

            test('Go to page plays on, and remembers where the page is now', async () => {
                await openWindow({ ...session, source });
                goTo = jest.fn(async () => ({ url: source.url, tabId: 9 }));
                button('goToPage').click();
                button('goToPage').click();
                await flush();
                expect(goTo.mock.calls).toEqual([[source]]);
                expect(audio.paused).toBe(false);
                goTo = jest.fn(async () => null);
                button('goToPage').click();
                await flush();
                expect(goTo).toHaveBeenCalledWith({ url: source.url, tabId: 9 });
                expect(status()).toBe('The page could not be opened.');
            });

            test('the page goes on from the same place, and reads later requests as usual', async () => {
                await openInPage(session);
                expect(status()).toBe('Playing sentence 2/2');
                expect(audio.currentTime).toBe(2.5);
                expect(audio.volume).toBe(0.4);
                expect(starts).toBe(1);
                expect(button('goToPage').hidden).toBe(true);
                expect(button('moveToWindow').hidden).toBe(false);
                await reload();
                expect(button('text-display').textContent).toContain('Something else entirely.');
                expect(status()).toBe('Playing sentence 1/1');
            });

            test('a player that comes too late for the session closes again', async () => {
                await openInPage(undefined);
                expect(posted()).toContain('CLOSE_KOKORO_PLAYER');
                expect(requests).toEqual([]);
            });
        });

        test('a reloaded window says that the reading has ended', async () => {
            await openWindow(undefined);
            expect(status()).toBe('This reading has ended. Start it again from the page.');
            expect(requests).toEqual([]);
        });
    });

    test('a website profile wins over general settings, also when those change (#205)', async () => {
        Object.assign(sync, { defaultSpeed: '1.0', autoScroll: false, skipRules: {} });
        await open({
            ...article('Story', 'Sentence one is here.'),
            pendingSiteSettings: { defaultSpeed: '1.5', autoScroll: true },
        });
        expect(audio.playbackRate).toBe(1.5);
        expect(window.kokoroAutoScroll).toBe(true);
        const [listener] = browser.storage.onChanged.addListener.mock.calls[0];
        listener({ autoScroll: { newValue: false }, highlightOnPage: { newValue: true } }, 'local');
        expect(window.kokoroAutoScroll).toBe(true);
        expect(window.kokoroHighlightOnPage).toBe(true); // not part of this profile
    });

    describe('skip rules (#203)', () => {
        const paper = {
            ...article('Paper', 'x'),
            pendingContent: [
                { type: 'text', content: 'The first claim is made here.' },
                { type: 'text', content: 'https://example.com/data' },
                { type: 'text', content: 'The second claim is made here.' },
                { type: 'h2', content: 'References' },
                { type: 'list-item', content: 'Doe wrote a book.', depth: 0, listType: 'ul' },
            ],
        };
        const notice = () => button('skipRuleNotice');
        const highlighted = () => document.querySelector('.sentence.highlight').textContent.trim();
        const skippedShown = () => [...document.querySelectorAll('.skipped-text')]
            .map(element => element.textContent.trim());

        test('skipped text is shown but never sent to the backend, and the rest stays seekable', async () => {
            sync.skipRules = { links: true, references: true };
            await open(paper);
            expect(skippedShown()).toEqual(
                ['https://example.com/data', 'References', 'Doe wrote a book.']);
            expect(button('skipRuleText').textContent).toBe('Not read aloud: 1 link, 1 reference.');
            await end();
            expect(highlighted()).toBe('The second claim is made here.');
            await end();
            expect(status()).toBe('Done');
            expect(requests.map(({ text }) => text)).toEqual(
                ['The first claim is made here.', 'The second claim is made here.']);
            document.querySelector('.sentence').click();
            await flush();
            expect(highlighted()).toBe('The first claim is made here.');
        });

        test('"Read them" reads everything from the current sentence on, for this text only', async () => {
            sync.skipRules = { links: true, references: true };
            await open(paper);
            await end();
            button('skipRuleToggle').click();
            await flush();
            expect(skippedShown()).toEqual([]);
            expect(highlighted()).toBe('The second claim is made here.');
            expect(audio.paused).toBe(false);
            await end();
            expect(highlighted()).toBe('References');

            button('skipRuleToggle').click();
            await flush();
            expect(skippedShown()).toHaveLength(3);
            expect(highlighted()).toBe('The second claim is made here.');

            button('skipRuleToggle').click();
            await flush();
            await reload();
            expect(skippedShown()).toHaveLength(3);
        });

        test('turning the rules off while paused does not start playback', async () => {
            sync.skipRules = { links: true };
            await open(paper);
            button('playPause').click();
            button('skipRuleToggle').click();
            await flush();
            expect(audio.paused).toBe(true);
        });

        test('no rule, no notice', async () => {
            await open(paper);
            expect(notice().hidden).toBe(true);
            expect(skippedShown()).toEqual([]);
        });

        test('a saved position in skipped text continues after it', async () => {
            sync.skipRules = { links: true };
            await openInReader({ ...paper, pendingStartIndex: 1 });
            expect(highlighted()).toBe('The second claim is made here.');
        });

        test('starting in a skipped last chapter does not read the one before it', async () => {
            sync.skipRules = { references: true };
            // Ornaments have nothing to say, and are not shown.
            const ornaments = Array.from({ length: 4 }, () => ({ type: 'text', content: '* * *' }));
            await openInReader({
                ...paper,
                pendingContent: [...ornaments, ...paper.pendingContent],
                pendingStartIndex: 7,
            });
            expect(status()).toBe('Your skip settings leave nothing to read here.');
            expect(requests).toEqual([]);

            button('skipRuleToggle').click();
            await flush();
            expect(highlighted()).toBe('References');
            button('skipRuleToggle').click();
            await flush();
            expect(highlighted()).toBe('The second claim is made here.');
        });
    });

    describe('continuous reading', () => {
        const fromReader = data => window.dispatchEvent(new MessageEvent('message', {
            data, source: window.parent, origin: window.location.origin,
        }));
        const endedMessages = () => window.postMessage.mock.calls
            .filter(([message]) => message?.type === 'KOKORO_READER_CHAPTER_ENDED');

        async function openChapter(revision, text) {
            await sendChapter({
                ...article('Chapter ' + revision, text),
                pendingAutoplay: true, pendingContinuousReader: true,
                pendingReaderReloadRevision: revision,
            });
        }

        beforeEach(async () => {
            window.history.replaceState({}, '', '?waitForData=true&readerSessionId=tab');
            jest.spyOn(window, 'postMessage').mockImplementation(() => {});
            await open({});
            await openChapter(1, 'Chapter one text.');
            await end();
            expect(status()).toBe('Loading next chapter...');
            expect(endedMessages()).toHaveLength(1);
        });

        afterEach(() => {
            window.postMessage.mockRestore();
            window.history.replaceState({}, '', window.location.pathname);
        });

        test('the reader hears about a failure during playback, not while paused (#201)', async () => {
            const failures = () => window.postMessage.mock.calls
                .filter(([message]) => message?.type === 'KOKORO_READER_PLAYBACK_FAILED')
                .map(([message]) => message.revision);
            failSynthesis = true;
            await openChapter(2, 'Chapter two text.');
            expect(failures()).toEqual([2]);
            await sendChapter({ pendingAutoplay: false, pendingReaderReloadRevision: 3 });
            expect(failures()).toEqual([2]);
        });

        test('Pause while the next chapter loads opens that chapter paused (#257)', async () => {
            button('playPause').click();
            await openChapter(2, 'Chapter two text.');
            expect(status()).toBe('Playing sentence 1/1');
            expect(audio.paused).toBe(true);
            expect(button('playPause').textContent).toBe('Play');

            button('playPause').click();
            await flush();
            expect(audio.paused).toBe(false);
            button('playPause').click();
            await openChapter(3, 'Chapter three text.'); // chosen by the user
            expect(audio.paused).toBe(false);
        });

        test('a skipped chapter that shares its file with the one before passes on (#203)', async () => {
            sync.skipRules = { references: true };
            const before = requests.length;
            await sendChapter({ pendingStartIndex: 1, pendingContent: [
                { type: 'text', content: 'Chapter one text.' },
                { type: 'h2', content: 'References' },
                { type: 'text', content: 'Doe wrote a book.' },
            ], pendingReaderReloadRevision: 2 });
            expect(requests).toHaveLength(before);
            expect(endedMessages()).toHaveLength(2);
        });

        test('the end-of-chapter timer does not start the next chapter (#204)', async () => {
            await openChapter(2, 'Chapter two starts. Chapter two ends.');
            button('sleepTimer').value = 'chapter';
            button('sleepTimer').dispatchEvent(new Event('change'));
            await end();
            expect(status()).toBe('Playing sentence 2/2');
            expect(audio.paused).toBe(false);
            await end();
            expect(status()).toBe('Done');
            expect(endedMessages()).toHaveLength(1);
        });

        test('a timer that expires while a chosen chapter loads keeps it paused (#204)', async () => {
            await openChapter(2, 'Chapter two text.');
            const loading = openChapter(3, 'Chapter three text.');
            button('playPause').click(); // the timer pauses the same way
            await loading;
            expect(status()).toBe('Playing sentence 1/1');
            expect(audio.paused).toBe(true);
        });

        test('reading on passes a chapter that is skipped as a whole (#203)', async () => {
            sync.skipRules = { links: true };
            const links = [1, 2].map(n => (
                { type: 'text', content: 'https://example.com/' + n }));
            await sendChapter({
                ...article('Links', 'x'),
                pendingContent: links, pendingReaderReloadRevision: 2,
            });
            expect(endedMessages().map(([message]) => message.revision)).toEqual([1, 2]);

            // Chosen from the chapter list, it stays open.
            await openChapter(3, 'Chapter three text.');
            await sendChapter({
                ...article('Links', 'x'),
                pendingContent: links, pendingReaderReloadRevision: 4,
            });
            expect(endedMessages()).toHaveLength(2);
            expect(status()).toBe('Your skip settings leave nothing to read here.');
        });

        describe('reading on passes a chapter without anything to read (#351)', () => {
            const revisions = () => endedMessages().map(([message]) => message.revision);
            const picture = [{ type: 'image', src: 'data:image/png;base64,AAAA' }];
            const russian = [{ type: 'text', content: 'Привет, мир.' }];

            async function openEmpty(revision, content, more = {}) {
                await sendChapter({
                    ...article('Plate', 'x'),
                    pendingContent: content, pendingAutoplay: true, pendingContinuousReader: true,
                    pendingReaderReloadRevision: revision, ...more,
                });
            }

            test('several in a row, up to the end of the book', async () => {
                await openEmpty(2, picture);
                await openEmpty(3, [{ type: 'text', content: '* * *' }]);
                await openEmpty(4, russian, { pendingTtsBackend: 'onnx' });
                expect(revisions()).toEqual([1, 2, 3, 4]);
                fromReader({ type: 'KOKORO_READER_LAST_CHAPTER', revision: 4 });
                expect(status()).toBe('Done');
                await openChapter(5, 'Chapter five text.');
                expect(status()).toBe('Playing sentence 1/1');
                expect(audio.paused).toBe(false);
            });

            test('but not when it was chosen, when paused, or without continuous reading', async () => {
                await openEmpty(2, picture, { pendingContinuousReader: false });
                expect(status()).toBe('Done');
                await openEmpty(3, picture);
                expect(revisions()).toEqual([1]);
                await openChapter(4, 'Chapter four text.');
                await end();
                button('playPause').click();
                await openEmpty(5, picture);
                expect(revisions()).toEqual([1, 4]);
            });

        });

        test('a chapter without text stops the audio, but not autoplay or the timer (#377)', async () => {
            await openChapter(2, 'Chapter two text.');
            button('sleepTimer').value = '15';
            button('sleepTimer').dispatchEvent(new Event('change'));
            expect(audio.paused).toBe(false);
            fromReader('STOP_KOKORO_CHAPTER');
            expect(audio.paused).toBe(true);
            await sendChapter({
                ...article('Plate', 'x'), pendingContent: [], pendingAutoplay: false,
                pendingReaderReloadRevision: 3,
            });
            expect(status()).toBe('Done');
            await openChapter(4, 'Chapter four text.');
            expect(audio.paused).toBe(false);
            expect(button('sleepTimer').value).toBe('15');
        });

        test('Play goes on after a chapter that could not be loaded (#376)', async () => {
            const empty = {
                ...article('Damaged', 'x'), pendingContent: [], pendingAutoplay: false,
                pendingContinuousReader: true, pendingReaderReloadRevision: 2,
            };
            await sendChapter(empty);
            expect(endedMessages()).toHaveLength(1); // of chapter 1
            button('playPause').click();
            expect(endedMessages().at(-1)[0].revision).toBe(2);
            expect(button('playPause').textContent).toBe('Pause');
            await openChapter(3, 'Chapter three text.');
            expect(audio.paused).toBe(false);

            // An article of the reading list would be marked as read.
            await sendChapter({ ...empty, pendingIsReadingList: true, pendingReaderReloadRevision: 4 });
            button('playPause').click();
            expect(endedMessages()).toHaveLength(2);
        });

        test('Close cancels the timer, and media keys then start nothing (#204)', async () => {
            button('sleepTimer').value = '15';
            button('sleepTimer').dispatchEvent(new Event('change'));
            fromReader('PAUSE_KOKORO_PLAYER');
            expect(button('sleepTimer').value).toBe('off');
            mediaKeys.play();
            await flush();
            expect(audio.paused).toBe(true);
        });

        test('a new document plays after Close while the next chapter loaded', async () => {
            fromReader('PAUSE_KOKORO_PLAYER');
            fromReader('RESUME_READER_AUTOPLAY');
            await openChapter(2, 'Another book text.');
            expect(audio.paused).toBe(false);
        });

        test('the last sentence of the book can be repeated more than once', async () => {
            fromReader({ type: 'KOKORO_READER_LAST_CHAPTER', revision: 1 });
            for (let i = 0; i < 2; i++) {
                expect(status()).toBe('Done');
                expect(button('playPause').textContent).toBe('Play');
                button('playPause').click();
                await flush();
                expect(audio.paused).toBe(false);
                await end();
            }
            expect(status()).toBe('Done');
            expect(endedMessages()).toHaveLength(1);

            await openChapter(2, 'Chapter two text.');
            await end();
            expect(endedMessages()).toHaveLength(2);
        });
    });

    describe('Retry and new chapters keep what the user has (#335, #350)', () => {
        const defaults = { defaultSpeed: '1.0', defaultVolume: '1' };
        const chosen = () => [audio.playbackRate, button('speed').value, audio.volume, button('volumeControl').value];
        const story = {
            ...article('Story', 'x'),
            pendingContent: [
                { type: 'text', content: 'Sentence one is here. Sentence two is here.' },
                { type: 'text', content: 'Sentence three is here. Sentence four is here. Sentence five is here.' },
            ],
        };

        function choose() {
            for (const [id, value, event] of [['speed', '1.5', 'change'], ['volumeControl', '0.4', 'input']]) {
                button(id).value = value;
                button(id).dispatchEvent(new Event(event));
            }
        }

        async function sendChapter(revision, snapshot = {}) {
            window.dispatchEvent(new MessageEvent('message', {
                source: window.parent, origin: window.location.origin,
                data: { type: 'KOKORO_READER_RELOAD', snapshot: {
                    ...article('Chapter', 'Chapter text ' + revision + '.'),
                    pendingReaderSessionId: 'tab', pendingReaderReloadRevision: revision,
                    pendingDocumentGeneration: 1, ...snapshot,
                } },
            }));
            await flush();
        }

        beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
        afterEach(() => console.error.mockRestore());

        test('the volume goes up to 200%, and stays at 100% without Web Audio (#416)', async () => {
            await open({ ...story, defaultVolume: '1.5' });
            const shown = () => [audio.volume, button('volumeControl').value, button('volumeValue').textContent,
                button('volumeControl').getAttribute('aria-valuetext')];
            expect(shown()).toEqual([1, '1.5', '150%', '150%']);
            await sendChapter(2, { pendingReaderSessionId: 'tab' });
            expect(shown()).toEqual([1, '1.5', '150%', '150%']);
            button('volumeControl').value = '0.7';
            button('volumeControl').dispatchEvent(new Event('input'));
            expect(shown()).toEqual([0.7, '0.7', '70%', '70%']);
        });

        test('Retry plays, also in a reader that does not start by itself', async () => {
            failSynthesis = true;
            await open({ ...story, pendingAutoplay: false });
            failSynthesis = false;
            button('retry').click();
            await flush();
            expect(status()).toBe('Playing sentence 1/5');
            expect(audio.paused).toBe(false);
        });

        test('Retry asks for the failed sentence of its block, and keeps speed and volume', async () => {
            sync = { ...defaults };
            await open(story);
            choose();
            failSynthesis = true;
            document.querySelectorAll('.sentence')[3].click();
            await flush();
            expect(status()).toMatch(/^Error playing audio/);
            failSynthesis = false;
            requests = [];
            button('retry').click();
            await flush();
            expect(status()).toBe('Playing sentence 4/5');
            expect(requests[0].text).toBe('Sentence four is here.');
            expect(audio.paused).toBe(false);
            expect(chosen()).toEqual([1.5, '1.5', 0.4, '0.4']);
        });

        test('other chapters keep speed and volume; another document has the defaults', async () => {
            window.history.replaceState({}, '', '?waitForData=true&readerSessionId=tab');
            sync = { ...defaults };
            await open({});
            await sendChapter(1);
            expect(chosen()).toEqual([1, '1.0', 1, '1']);
            choose();
            await sendChapter(2);
            expect(chosen()).toEqual([1.5, '1.5', 0.4, '0.4']);
            // The next article of the reading list, from a website with a profile.
            await sendChapter(3, { pendingSiteSettings: { defaultSpeed: '2.0' } });
            expect(chosen()).toEqual([1.5, '1.5', 0.4, '0.4']);
            await sendChapter(4, { pendingDocumentGeneration: 2, pendingSiteSettings: { defaultSpeed: '2.0' } });
            expect(chosen()).toEqual([2, '2.0', 1, '1']);
        });

        test('another document has the normal speed and volume when no defaults are stored', async () => {
            window.history.replaceState({}, '', '?waitForData=true&readerSessionId=tab');
            await open({});
            await sendChapter(1);
            choose();
            await sendChapter(2);
            expect(chosen()).toEqual([1.5, '1.5', 0.4, '0.4']);
            await sendChapter(3, { pendingDocumentGeneration: 2 });
            expect(chosen()).toEqual([1, '1.0', 1, '1']);
        });

        test('the reading list goes on after an unreadable article by the failure alone (#351)', async () => {
            window.history.replaceState({}, '', '?waitForData=true&readerSessionId=tab');
            const posted = jest.spyOn(window, 'postMessage').mockImplementation(() => {});
            const list = { pendingContinuousReader: true, pendingIsReadingList: true };
            await open({});
            await sendChapter(1, list);
            await end();
            await sendChapter(2, { ...article('Story', 'Привет, мир.'), ...list, pendingTtsBackend: 'onnx' });
            expect(posted.mock.calls.map(([message]) => message).filter(({ type }) =>
                /CHAPTER_ENDED|PLAYBACK_FAILED/.test(type)).map(({ type, revision }) => type + revision))
                .toEqual(['KOKORO_READER_CHAPTER_ENDED1', 'KOKORO_READER_PLAYBACK_FAILED2']);
            posted.mockRestore();
        });

        test('the switch for skipped text keeps them, another article on a page does not', async () => {
            sync = { ...defaults, skipRules: { links: true } };
            const page = { ...story, pendingContent: [
                ...story.pendingContent, { type: 'text', content: 'https://example.com/data' }] };
            await open(page);
            choose();
            button('skipRuleToggle').click();
            await flush();
            expect(chosen()).toEqual([1.5, '1.5', 0.4, '0.4']);
            await reload();
            expect(chosen()).toEqual([1, '1.0', 1, '1']);
        });
    });

    test('Retry keeps the content of this player (#258)', async () => {
        const logger = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            failSynthesis = true;
            await open(article('Tab A', 'Tab A article text here.'));
            expect(status()).toMatch(/^Error playing audio/);
            Object.assign(waiting, article('Tab B', 'Tab B private text here.'),
                { pendingStartIndex: 4, pendingAutoplay: false });
            failSynthesis = false;
            button('retry').click();
            await flush();
            expect(button('pageTitle').textContent).toBe('Tab A');
            expect(button('text-display').textContent).toContain('Tab A article');
            expect(requests.map(request => request.text)).toEqual(['Tab A article text here.']);
            expect(audio.play).toHaveBeenCalledTimes(1);
        } finally {
            logger.mockRestore();
        }
    });

    test('preferences saved only in synced storage apply to the player (#264)', async () => {
        Object.assign(sync, {
            defaultSpeed: '1.5', defaultVolume: '0.5', autoScroll: true, highlightOnPage: true,
        });
        await open(article('Story', 'Sentence one is here.'));
        expect(audio.playbackRate).toBe(1.5);
        expect(audio.volume).toBe(0.5);
        expect(window.kokoroAutoScroll).toBe(true);
        expect(window.kokoroHighlightOnPage).toBe(true);
    });

    test('cancelling an export keeps the request that playback started (#268)', async () => {
        holdSynthesis = true;
        await open(article('Story', 'Sentence one is here.', 'Sentence two is here.',
            'Sentence three is here.'));
        await finish('Sentence one is here.');
        expect(fetched('Sentence two is here.')).toHaveLength(1);
        // An empty ID3 tag and one MPEG-1 Layer III frame.
        const mp3 = new Uint8Array(427);
        mp3.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0xFF, 0xFB, 0x90]);
        global.fetch = jest.fn(async () => ({
            ok: true, headers: { get: () => 'audio/mpeg' }, arrayBuffer: async () => mp3.buffer,
        }));
        button('exportScope').value = 'article';
        button('saveAudio').click();
        await flush();
        expect(button('exportProgressLabel').textContent).toMatch(/2/);
        button('cancelExport').click();
        await flush();
        expect(cancelled).toEqual([]);

        await finish('Sentence two is here.');
        await end();
        expect(status()).toBe('Playing sentence 2/3');
        expect(fetched('Sentence two is here.')).toHaveLength(1);
        expect(audio.play).toHaveBeenCalledTimes(2);
    });
});
