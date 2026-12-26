/**
 * @jest-environment jsdom
 *
 * The popup API key field: restore, save with the URL, and probe with Bearer auth.
 */
const {
    loadPopupDom, createPopupModuleLoader, installDefaultPopupGlobals,
} = require('./popup-test-harness.js');

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r)); };
const byId = (id) => document.getElementById(id);

describe('popup API key', () => {
    let popup;
    let harness;
    let sync;

    async function openPopup(stored = {}) {
        jest.resetModules();
        loadPopupDom();
        installDefaultPopupGlobals();
        sync = {
            apiUrl: 'http://127.0.0.1:8880/v1/',
            ttsBackend: 'fastapi',
            voice: 'af_sarah',
            ...stored,
        };
        const read = (area) => async (defaults) => ({
            ...defaults,
            ...Object.fromEntries(Object.entries(area).filter(([key]) => key in defaults)),
        });
        browser.storage.sync.get = jest.fn(read(sync));
        browser.storage.sync.set = jest.fn(async (values) => { Object.assign(sync, values); });
        browser.storage.local.get = jest.fn(read({}));
        global.caches = {};
        global.TransformStream = class {};
        global.Response = class {};
        harness?.detachDocumentListeners();
        harness = createPopupModuleLoader();
        popup = harness.loadPopupModule();
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flush();
    }

    afterEach(() => harness.detachDocumentListeners());

    test('a stored key is shown in the field', async () => {
        await openPopup({ apiKey: 'kok-1' });
        expect(byId('apiKey').value).toBe('kok-1');
    });

    test('Save commits the trimmed key together with the URL', async () => {
        await openPopup();
        byId('apiUrl').value = 'http://kokoro.example:8880/v1';
        byId('apiKey').value = '  kok-2  ';
        const result = await popup.saveOptions(false, { commitApiUrl: true });
        expect(result.ok).toBe(true);
        expect(sync).toMatchObject({
            apiUrl: 'http://kokoro.example:8880/v1/',
            apiKey: 'kok-2',
        });
        expect(byId('apiKey').value).toBe('kok-2');
    });

    test('the connection probe authenticates with the stored key', async () => {
        await openPopup({ apiKey: 'kok-1' });
        global.fetch = jest.fn(async () => ({
            ok: true, status: 200,
            json: async () => ({ status: 'ok', voices: ['af_alloy'] }),
            headers: { get: () => 'application/json' },
        }));
        await popup.refreshBackendStatus('http://127.0.0.1:8880/v1/');
        expect(global.fetch.mock.calls.length).toBeGreaterThan(0);
        for (const [, options] of global.fetch.mock.calls) {
            expect(options.headers).toMatchObject({ Authorization: 'Bearer kok-1' });
        }
    });

    test('no stored key means no Authorization header', async () => {
        await openPopup();
        global.fetch = jest.fn(async () => ({
            ok: true, status: 200,
            json: async () => ({ status: 'ok', voices: ['af_alloy'] }),
            headers: { get: () => 'application/json' },
        }));
        await popup.refreshBackendStatus('http://127.0.0.1:8880/v1/');
        expect(global.fetch.mock.calls.length).toBeGreaterThan(0);
        for (const [, options] of global.fetch.mock.calls) {
            expect(options.headers.Authorization).toBeUndefined();
        }
    });
});