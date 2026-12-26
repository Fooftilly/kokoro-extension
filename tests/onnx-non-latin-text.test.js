/**
 * @jest-environment jsdom
 */
/**
 * ONNX speaks only English. Text in another script must not stop playback or
 * fail an export, and must still reach the other backends (#250).
 * Real player, text processor, export code and English phonemizer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { phonemizeEnglish } from '../english-g2p.js';
import { encodePcm16Wav } from '../pcm-wav.js';

const DICTIONARY = new Map(Object.entries({
    hello: 'HH AH0 L OW1', there: 'DH EH1 R', goodbye: 'G UH2 D B AY1', now: 'N AW1',
    facade: 'F AH0 S AA1 D', nino: 'N IY1 N Y OW0',
}));
const MIXED = 'Hello there. Это русское предложение. Goodbye now.';
const RUSSIAN = 'Это русское предложение. И это тоже.';

let mockManager;
jest.mock('../audio-manager.js', () => ({
    fingerprintAudioSettings: jest.fn(() => 'mock-settings-key'),
    AUDIO_SETTINGS_KEYS: ['pendingTtsBackend'],
    AudioManager: jest.fn(() => mockManager),
}));

const html = fs.readFileSync(path.join(__dirname, '../overlay.html'), 'utf8');
const element = id => document.getElementById(id);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('text ONNX cannot read', () => {
    let spoken;
    let listeners;
    let chapters;
    const previousUrl = window.location.pathname;
    const realParent = window.parent;

    beforeEach(() => {
        jest.resetModules();
        spoken = [];
        listeners = [];
        const speak = (text, settings) => {
            if (settings.pendingTtsBackend === 'onnx') phonemizeEnglish(text, DICTIONARY);
            spoken.push(text);
            return 'blob:clip';
        };
        mockManager = {
            generation: 0,
            audioCache: new Map(),
            clear: jest.fn(),
            setDefaultSettings(settings) { this.settings = settings; },
            setSentences(sentences) { this.sentences = sentences; },
            getAudio: jest.fn(async index => {
                const url = speak(mockManager.sentences[index].text, mockManager.settings);
                mockManager.audioCache.set(index, { url, pending: false });
                return url;
            }),
            exportAudioForText: jest.fn(async (text, { settings }) =>
                ({ url: speak(text, settings), release: jest.fn() })),
            pinAudio: jest.fn(() => jest.fn()),
            getPlayback: async (index) => ({ url: await mockManager.getAudio(index) }),
            retainWindow: jest.fn(),
            prioritizeNavigation: jest.fn(),
            prefetch: jest.fn(),
            evictAudio: jest.fn(),
        };
        global.browser = {
            storage: {
                local: { get: jest.fn(async () => ({})), set: jest.fn() },
                sync: { get: jest.fn(async () => ({})) },
                onChanged: { addListener: jest.fn() },
            },
            downloads: {
                download: jest.fn(async () => 1),
                cancel: jest.fn(async () => {}),
                onChanged: {
                    addListener: jest.fn(listener => setTimeout(
                        () => listener({ id: 1, state: { current: 'complete' } }), 5)),
                    removeListener: jest.fn(),
                },
            },
            runtime: {
                onMessage: { addListener: jest.fn() }, sendMessage: jest.fn(async () => {}) },
        };
        const wav = encodePcm16Wav(new Float32Array(48), 24000);
        // One MPEG-1 Layer III frame (128 kbps, 44.1 kHz).
        const mp3 = new Uint8Array(417);
        mp3.set([0xFF, 0xFB, 0x90, 0x00]);
        global.fetch = jest.fn(async () => {
            const isMp3 = mockManager.settings.pendingTtsBackend === 'fastapi';
            return {
                ok: true,
                headers: { get: () => (isMp3 ? 'audio/mpeg' : 'audio/wav') },
                arrayBuffer: async () => new Uint8Array(isMp3 ? mp3 : wav).buffer,
            };
        });
        URL.createObjectURL = jest.fn(() => 'blob:export');
        URL.revokeObjectURL = jest.fn();
        Element.prototype.scrollIntoView = jest.fn();
        window.focus = jest.fn();
        window.HTMLMediaElement.prototype.play = jest.fn(async () => {});
        window.HTMLMediaElement.prototype.pause = jest.fn();
        window.HTMLMediaElement.prototype.load = jest.fn();
        window.DOMPurify = require('dompurify');
        document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)[1];
        document.body.querySelectorAll('script').forEach(script => script.remove());
    });

    afterEach(() => {
        for (const args of listeners) window.removeEventListener(...args);
        window.history.replaceState({}, '', previousUrl);
        window.parent = realParent;
        jest.restoreAllMocks();
    });

    /** Open `content` in the player as a chapter of the document reader. */
    async function open(pendingTtsBackend, content, pendingAutoplay = false) {
        const add = window.addEventListener.bind(window);
        jest.spyOn(window, 'addEventListener').mockImplementation((...args) => {
            listeners.push(args);
            add(...args);
        });
        const send = data => window.dispatchEvent(new MessageEvent('message', {
            data, source: window.parent, origin: window.location.origin,
        }));
        // A distinct parent: the player is inside the document reader's page.
        window.parent = { postMessage: jest.fn(message => {
            if (message?.type !== 'KOKORO_EXPORT_DOCUMENT_REQUEST') return;
            queueMicrotask(() => send({
                type: 'KOKORO_EXPORT_DOCUMENT_RESPONSE',
                requestId: message.requestId, ok: true, title: 'Book', chapters,
            }));
        }) };
        window.history.replaceState({}, '', '/overlay.html?waitForData=true&readerSessionId=s1');
        require('../overlay.js');
        send({
            type: 'KOKORO_READER_RELOAD',
            snapshot: {
                pendingText: content,
                pendingContent: [{ type: 'text', content }],
                pendingTitle: 'Chapter',
                pendingAutoplay,
                pendingTtsBackend,
                pendingReaderReloadRevision: 1,
                pendingDocumentExportAvailable: true,
                pendingReaderSessionId: 's1',
            },
        });
        await wait(20);
    }

    async function save(scope) {
        spoken = [];
        element('exportScope').value = scope;
        element('saveAudio').click();
        await wait(60);
    }

    const loaded = () => mockManager.sentences.map(sentence => sentence.text).join(' ');
    const status = () => element('status').textContent;

    test('playback leaves the text out, keeps its neighbours, and says so', async () => {
        await open('onnx', MIXED);
        expect(loaded()).toBe('Hello there. Goodbye now.');
        expect(element('skipNotice').hidden).toBe(false);
        expect(element('skipNotice').textContent).toBe("Skipped 1 sentence ONNX can't read");
        expect(status()).not.toMatch(/fail|error|pronunciation/i);
    });

    test('chapter export succeeds', async () => {
        await open('onnx', MIXED);
        await save('chapter');
        expect(status()).toBe('Download started');
        expect(spoken.join(' ')).toBe('Hello there. Goodbye now.');
        expect(browser.downloads.download).toHaveBeenCalledTimes(1);
    });

    test('a word that was split at the end of a line reaches the voice with its hyphen', async () => {
        const split = 'Hel-lo there. Good-bye now.';
        await open('onnx', split);
        expect(loaded()).toBe(split);
        await save('chapter');
        expect(status()).toBe('Download started');
        expect(spoken.join(' ')).toBe(split);
    });

    test('words with accents reach the voice as they are written, so that it finds them (#213)', async () => {
        const accents = 'Hello façade. Goodbye Niño.';
        await open('onnx', accents);
        expect(loaded()).toBe(accents);
        await save('chapter');
        expect(status()).toBe('Download started');
        expect(spoken.join(' ')).toBe(accents);
    });

    test('whole-document export succeeds and reports what it skipped', async () => {
        chapters = [{ text: MIXED }, { text: RUSSIAN }, { text: 'Hello now.' }];
        await open('onnx', 'Hello there.');
        expect(element('skipNotice').hidden).toBe(true);
        await save('document');
        expect(status()).toBe("Download started. Skipped 3 sentences ONNX can't read");
        expect(spoken.join(' ')).toBe('Hello there. Goodbye now. Hello now.');
    });

    test('a text with nothing to read explains why', async () => {
        chapters = [{ text: RUSSIAN }];
        await open('onnx', RUSSIAN);
        expect(mockManager.sentences).toEqual([]);
        expect(status()).toMatch(/ONNX backend reads only English/);
        await save('document');
        expect(status()).toMatch(/Could not save audio: The ONNX backend reads only English/);
        expect(browser.downloads.download).not.toHaveBeenCalled();
    });

    test.each([[true, [1]], [false, []]])(
        'the reader hears that nothing can be read, with autoplay %s (#201)', async (autoplay, expected) => {
            await open('onnx', RUSSIAN, autoplay);
            expect(window.parent.postMessage.mock.calls.map(([message]) => message)
                .filter((message) => message?.type === 'KOKORO_READER_PLAYBACK_FAILED')
                .map(({ revision }) => revision)).toEqual(expected);
        });

    test('an unknown English word still fails the export', async () => {
        await open('onnx', 'Hello zyxxy.');
        await save('chapter');
        expect(status()).toMatch(/Could not save audio: .*zyxxy/i);
    });

    test.each([
        ['fastapi', /^2 files are in your downloads, in the folder Book-document-/],
        ['mediapipe', /^Download started$/],
    ])('%s still receives every sentence', async (backend, result) => {
        chapters = [{ text: RUSSIAN }];
        await open(backend, MIXED);
        expect(loaded()).toMatch(/русское/);
        expect(element('skipNotice').hidden).toBe(true);
        await save('document');
        expect(status()).toMatch(result);
        expect(spoken.join(' ')).toBe(RUSSIAN);
    });
});
