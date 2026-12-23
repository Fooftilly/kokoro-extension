/** @jest-environment jsdom */
/** Pasted text in the real reader page (#202). */
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { TextEncoder, TextDecoder } from 'node:util';

const html = fs.readFileSync(path.join(__dirname, '../reader.html'), 'utf8');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const byId = id => document.getElementById(id);

describe('pasted text (#202)', () => {
    let store;
    let sync;
    let snapshots;
    let listeners;

    beforeEach(() => {
        jest.resetModules();
        Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
        Object.assign(window, { TextEncoder, TextDecoder });
        store = {};
        sync = { ttsBackend: 'mediapipe', autoplayReader: false };
        snapshots = [];
        listeners = [];
        document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)[1];
        document.body.querySelectorAll('script').forEach(script => script.remove());
        global.browser = {
            tabs: { getCurrent: jest.fn(async () => ({ id: 55 })) },
            runtime: { onMessage: { addListener: jest.fn() } },
            storage: {
                local: {
                    get: jest.fn(async () => ({ ...store })),
                    set: jest.fn(async values => { Object.assign(store, values); }),
                    remove: jest.fn(async keys => {
                        for (const key of [keys].flat()) delete store[key];
                    }),
                },
                sync: { get: jest.fn(async () => sync) },
            },
        };
        Object.defineProperty(byId('playerFrame'), 'contentWindow', { value: {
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
    });

    afterEach(() => {
        for (const args of listeners) window.removeEventListener(...args);
    });

    function type(text) {
        byId('pasteText').value = text;
        byId('pasteText').dispatchEvent(new Event('input'));
    }

    async function start(text) {
        const before = snapshots.length;
        type(text);
        byId('pasteForm').dispatchEvent(new Event('submit', { cancelable: true }));
        for (let i = 0; i < 50 && snapshots.length === before; i++) await wait(10);
        return snapshots[before];
    }

    test('Start reads the text at once and stores none of it', async () => {
        store.pendingText = 'older text';
        const snapshot = await start('Prvi pasus, čćžšđ.\n\nSecond private paragraph.');
        expect(snapshot.pendingTitle).toBe('Pasted text');
        expect(snapshot.pendingAutoplay).toBe(true);
        expect(snapshot.pendingTtsBackend).toBe('mediapipe');
        expect(snapshot.pendingApiUrl).toBeFalsy();
        expect(snapshot.pendingContent.map(block => block.content))
            .toEqual(['Prvi pasus, čćžšđ.', 'Second private paragraph.']);
        expect(byId('filePickerOverlay').style.display).toBe('none');

        const fromPlayer = data => window.dispatchEvent(new MessageEvent('message', {
            data, origin: window.location.origin, source: byId('playerFrame').contentWindow,
        }));
        const revision = snapshot.pendingReaderReloadRevision;
        fromPlayer({ type: 'KOKORO_READER_RELOAD_READY', revision,
            readerSessionId: snapshot.pendingReaderSessionId });
        fromPlayer({ type: 'KOKORO_READING_PROGRESS', revision, blockIndex: 1 });
        await wait(450);
        const written = JSON.stringify([store, browser.storage.local.set.mock.calls]);
        expect(written).not.toMatch(/pasus|private|readerProgress|older/);
    });

    test('a new text replaces the previous one', async () => {
        await start('First text.');
        byId('openAnotherDocument').click();
        const second = await start('Second text.');
        expect(second.pendingContent.map(block => block.content)).toEqual(['Second text.']);
        expect(second.pendingReaderReloadRevision)
            .toBeGreaterThan(snapshots[0].pendingReaderReloadRevision);
    });

    test.each([
        ['  \n ', /Paste or type/], ['a'.repeat(200_001), /too long.*200,000/],
    ])('refuses empty and too long text', async (text, message) => {
        type(text);
        byId('pasteForm').dispatchEvent(new Event('submit', { cancelable: true }));
        await wait(20);
        expect(byId('errorMsg').textContent).toMatch(message);
        expect(byId('errorMsg').style.display).toBe('block');
        expect(snapshots).toEqual([]);
    });

    test('shows the characters left, and Clear empties the field', () => {
        type('hello');
        expect(byId('pasteCount').textContent).toBe('199,995 characters left');
        type('a'.repeat(200_002));
        expect(byId('pasteCount').textContent).toBe('2 characters too many');
        byId('clearPastedText').click();
        expect(byId('pasteText').value).toBe('');
        expect(byId('pasteCount').textContent).toBe('200,000 characters left');
    });

    test('Save as TXT downloads the text', async () => {
        const files = [];
        URL.createObjectURL = jest.fn(file => { files.push(file); return 'blob:text'; });
        const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        type('Keep this.');
        byId('savePastedText').click();
        expect(click.mock.contexts[0].download).toBe('Pasted text.txt');
        expect(files[0].size).toBe(10);
        click.mockRestore();
    });
});
