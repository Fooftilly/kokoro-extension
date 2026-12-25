/**
 * @jest-environment jsdom
 */
/** The real player, audio manager and ONNX text step, without the model. */
import fs from 'node:fs';
import path from 'node:path';

const html = fs.readFileSync(path.join(__dirname, '../overlay.html'), 'utf8');
const flush = () => new Promise(resolve => setTimeout(resolve, 30));
const words = ['it IH1 T', 'is IH1 Z', 'good G UH1 D', 'all AO1 L', 'nice N AY1 S'].join('\n');
// Three unknown words in small letters are another language, which is refused.
const FOREIGN = 'Danas je lijep dan i sunce sija.';
const NO_MODEL = 'ONNX Kokoro model and voice not installed; download model assets first.';

let audio;
let listeners;
let messages;
let saved;
let spoken;
let provider;
let waiting; // the text that the background script has for the player

const element = id => document.getElementById(id);
const status = () => element('status').textContent;
const notice = () => (element('skipNotice').hidden ? '' : element('skipNotice').textContent);

async function click(id) {
    element(id).click();
    await flush();
}

async function end() {
    audio.isPaused = true;
    audio.dispatchEvent(new Event('ended'));
    await new Promise(resolve => setTimeout(resolve, 60));
    await flush();
}

/** Messages from the player to the reader. */
const posted = type => window.postMessage.mock.calls.map(([message]) => message)
    .filter(message => message.type === type);

const story = sentences => ({
    pendingTitle: 'Story', pendingText: sentences.join(' '),
    pendingContent: sentences.map(content => ({ type: 'text', content })),
    pendingTtsBackend: 'onnx',
});

async function open(sentences, data = {}) {
    await start({ ...story(sentences), ...data });
}

/** Only the reader has chapters. */
async function openInReader(sentences, data = {}) {
    window.history.replaceState({}, '', '?waitForData=true&readerSessionId=tab');
    await start({});
    await sendChapter(1, sentences, data);
}

async function sendChapter(revision, sentences, data = {}) {
    window.dispatchEvent(new MessageEvent('message', {
        source: window.parent, origin: window.location.origin,
        data: { type: 'KOKORO_READER_RELOAD', snapshot: {
            ...story(sentences), pendingReaderReloadRevision: revision, pendingReaderSessionId: 'tab', ...data,
        } },
    }));
    await flush();
}

async function start(local) {
    waiting = local;
    if (!window.location.search) window.history.replaceState({}, '', '?reading=first');
    browser.storage.local.get.mockImplementation(async keys => Object.fromEntries(
        keys.filter(key => key in local).map(key => [key, local[key]])));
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

beforeEach(() => {
    jest.resetModules();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    saved = [];
    listeners = [];
    messages = [];
    spoken = 0;
    global.browser = {
        storage: {
            local: { get: jest.fn(), set: jest.fn() },
            sync: { get: jest.fn(async () => ({})) },
            onChanged: { addListener: jest.fn() },
        },
        downloads: { download: jest.fn(async ({ filename }) => saved.push(filename)) },
        runtime: {
            getURL: () => 'chrome-extension://id/',
            onMessage: { addListener: jest.fn() },
            sendMessage: jest.fn(async (message) => {
                messages.push(message.action);
                return message.action === 'TAKE_READING' ? { ...waiting } : undefined;
            }),
        },
        extension: { inIncognitoContext: false },
    };
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
        request: (_name, _options, work) => work(),
    } });
    const blobs = [];
    URL.createObjectURL = blob => 'blob:' + blobs.push(blob);
    URL.revokeObjectURL = jest.fn();
    global.fetch = jest.fn(async url => ({
        ok: true, headers: { get: () => 'audio/wav' },
        arrayBuffer: () => new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.readAsArrayBuffer(blobs[url.slice('blob:'.length) - 1]);
        }),
    }));
    const { OnnxKokoroProvider } = require('../onnx-provider.js');
    provider = OnnxKokoroProvider.prototype;
    const { parseEnglishLexicon } = require('../english-g2p.js');
    jest.spyOn(provider, 'englishLexicon').mockImplementation(async () => parseEnglishLexicon(words));
    jest.spyOn(provider, 'synthesizePhonemes').mockImplementation(async () => {
        spoken++;
        return { samples: new Float32Array(100), sampleRateHz: 24000 };
    });
    Element.prototype.scrollIntoView = jest.fn();
    window.DOMPurify = require('dompurify');
    jest.spyOn(window, 'postMessage').mockImplementation(() => {});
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
        audio.isPaused = true;
        audio.dispatchEvent(new Event('pause'));
    });
    audio.load = jest.fn();
});

afterEach(() => {
    for (const args of listeners) window.removeEventListener(...args);
    window.history.replaceState({}, '', window.location.pathname);
    jest.restoreAllMocks();
});

describe('sentences that the ONNX voice cannot read (#334)', () => {
    test('reading goes on after one, and says so once', async () => {
        await open(['It is good.', FOREIGN, 'All is good.']);
        expect(status()).toBe('Playing sentence 1/3');
        expect(notice()).toBe('');
        await end();
        expect(status()).toBe('Playing sentence 3/3');
        expect(audio.paused).toBe(false);
        expect(notice()).toBe("Skipped 1 sentence ONNX can't read");
        expect(element('retry').style.display).toBe('none');

        // Previous passes it in the other direction.
        await click('seekBack');
        expect(status()).toBe('Playing sentence 1/3');
        await end();
        expect(status()).toBe('Playing sentence 3/3');
        expect(notice()).toBe("Skipped 1 sentence ONNX can't read");
        await end();
        expect(status()).toBe('Done');
    });

    test('the first and the last sentence can be such sentences', async () => {
        await open([FOREIGN, 'It is good.', FOREIGN]);
        expect(status()).toBe('Playing sentence 2/3');
        await click('seekBack');
        expect(status()).toBe('Playing sentence 2/3');
        await end();
        expect(status()).toBe('Done');
        expect(element('playPause').textContent).toBe('Play');
        expect(element('loadingSpinner').style.display).toBe('none');
        expect(notice()).toBe("Skipped 2 sentences ONNX can't read");
    });

    test('a paused player stays paused', async () => {
        await open(['It is good.', FOREIGN, 'All is good.']);
        await click('playPause');
        await click('seekFwd');
        expect(status()).toBe('Playing sentence 3/3');
        expect(audio.paused).toBe(true);
        expect(element('playPause').textContent).toBe('Play');
    });

    test('the sleep timer stops at the end of a chapter that ends with one', async () => {
        await openInReader(['It is good.', FOREIGN]);
        element('sleepTimer').value = 'chapter';
        element('sleepTimer').dispatchEvent(new Event('change'));
        await end();
        expect(status()).toBe('Done');
        expect(element('sleepRemaining').textContent).toMatch(/^Paused/);
    });

    test('without any readable sentence, the error gives the reason', async () => {
        await open([FOREIGN, FOREIGN]);
        expect(status()).toMatch(/^The ONNX backend reads only English and can't read this text\./);
        expect(element('retry').style.display).toBe('inline-flex');
        expect(spoken).toBe(0);
    });

    test('without any readable sentence, the saved place stays where reading started', async () => {
        const text = [FOREIGN, FOREIGN, FOREIGN, FOREIGN];
        await openInReader(text, { pendingStartIndex: 1 });
        expect(status()).toMatch(/^The ONNX backend reads only English/);
        expect(posted('KOKORO_READING_PROGRESS').map(({ blockIndex }) => blockIndex)).toEqual([1]);
        expect(document.querySelector('.sentence.highlight')).toBe(document.querySelectorAll('.sentence')[1]);
        await click('seekBack');
        await click('seekBack');
        expect(status()).toMatch(/^The ONNX backend reads only English/);
        expect(posted('KOKORO_READING_PROGRESS').map(({ blockIndex }) => blockIndex)).toEqual([1, 0, 0]);
    });

    test('the saved place follows the sentences that are read', async () => {
        await openInReader(['It is good.', FOREIGN, FOREIGN, 'All is good.']);
        await end();
        expect(posted('KOKORO_READING_PROGRESS').map(({ blockIndex }) => blockIndex)).toEqual([0, 1, 3]);
    });

    test('reading goes on past a chapter without any readable sentence', async () => {
        const book = { pendingContinuousReader: true };
        const ended = () => posted('KOKORO_READER_CHAPTER_ENDED').map(({ revision }) => revision);
        await openInReader(['It is good.'], book);
        await end();
        await sendChapter(2, [FOREIGN, FOREIGN], book);
        expect(status()).toBe('Loading next chapter...');
        expect(ended()).toEqual([1, 2]);
        await sendChapter(3, ['All is good.'], book);
        expect(status()).toBe('Playing sentence 1/1');
        expect(audio.paused).toBe(false);

        // A chapter that the user opens says why there is no voice.
        await sendChapter(4, [FOREIGN], book);
        expect(status()).toMatch(/^The ONNX backend reads only English/);
        expect(ended()).toEqual([1, 2]);
    });

    test('the reading list goes on after such an article by the failure alone', async () => {
        const list = { pendingContinuousReader: true, pendingIsReadingList: true };
        await openInReader(['It is good.'], list);
        await end();
        await sendChapter(2, [FOREIGN], list);
        expect(posted('KOKORO_READER_CHAPTER_ENDED')).toHaveLength(1);
        expect(posted('KOKORO_READER_PLAYBACK_FAILED')).toHaveLength(1);
    });

    test('a missing model still stops the reading', async () => {
        provider.synthesizePhonemes.mockRejectedValue(new Error(NO_MODEL));
        await open(['It is good.', FOREIGN, 'All is good.']);
        expect(status()).toMatch(/^Error playing audio \(ONNX\)\. .* if the model is missing\.$/);
        expect(element('retry').style.display).toBe('inline-flex');
        expect(notice()).toBe('');
    });

    test('an export leaves it out and says so', async () => {
        await open(['It is good.', FOREIGN, 'All is good.']);
        element('exportScope').value = 'article';
        await click('saveAudio');
        await flush();
        expect(saved).toEqual(['Story-article.wav']);
        expect(status()).toBe("Download started. Skipped 1 sentence ONNX can't read");
    });

    test('an export without any readable sentence gives the reason', async () => {
        await open([FOREIGN, FOREIGN]);
        element('exportScope').value = 'article';
        await click('saveAudio');
        await flush();
        expect(saved).toEqual([]);
        expect(status()).toBe("Could not save audio: The chosen voice can't read this text");
    });
});

describe('voices on this device in a private window (#336)', () => {
    test.each([
        ['onnx', 'englishLexicon', 'English dictionary not installed. Download it in the TTS model manager.'],
        ['onnx', 'synthesizePhonemes', NO_MODEL],
        ['mediapipe', 'initialize', 'MediaPipe Kokoro model is not installed. Download it explicitly first.'],
    ])('%s: the player says why there is no voice (%s)', async (backend, method, message) => {
        const { MediaPipeKokoroProvider } = require('../mediapipe-provider.js');
        jest.spyOn(backend === 'onnx' ? provider : MediaPipeKokoroProvider.prototype, method)
            .mockRejectedValue(new Error(message));
        browser.extension.inIncognitoContext = true;
        await open(['It is good.'], { pendingTtsBackend: backend });
        expect(status()).toMatch(/private window can't use the downloaded model.*normal window/);
        // Nothing goes to a server without being asked for.
        expect(messages).not.toContain('FETCH_TTS_AUDIO');
    });

    test('another failure there keeps the general message', async () => {
        provider.synthesizePhonemes.mockRejectedValue(new Error('out of memory'));
        browser.extension.inIncognitoContext = true;
        await open(['It is good.']);
        expect(status()).toMatch(/^Error playing audio \(ONNX\)/);
    });
});
