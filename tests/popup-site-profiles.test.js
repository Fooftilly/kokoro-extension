/**
 * @jest-environment jsdom
 */
const {
    loadPopupDom, createPopupModuleLoader, installDefaultPopupGlobals,
} = require('./popup-test-harness.js');

const SITE = 'https://news.example.com';
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r)); };
const byId = (id) => document.getElementById(id);

describe('popup site profiles (#205)', () => {
    let popup;
    let harness;
    let sync;
    let local;

    async function openPopup(url = SITE + '/story?id=7') {
        jest.resetModules();
        harness?.detachDocumentListeners();
        loadPopupDom();
        installDefaultPopupGlobals();
        const area = (store) => ({
            get: jest.fn(async (defaults) => ({
                ...defaults,
                ...Object.fromEntries(Object.entries(store).filter(([key]) => key in defaults)),
            })),
            set: jest.fn(async (values) => { Object.assign(store, structuredClone(values)); }),
        });
        browser.storage = { sync: area(sync), local: area(local) };
        browser.tabs.query = jest.fn(async () => [{ id: 1, url }]);
        harness = createPopupModuleLoader();
        popup = harness.loadPopupModule();
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flush();
    }

    async function choose(id, value) {
        byId(id).value = value;
        byId(id).dispatchEvent(new Event('change'));
        await flush();
    }

    beforeEach(async () => {
        global.structuredClone ??= (value) => JSON.parse(JSON.stringify(value));
        sync = { ttsBackend: 'fastapi', voice: 'af_sarah', defaultSpeed: '1.0' };
        local = {};
        await openPopup();
    });

    afterEach(() => harness.detachDocumentListeners());

    test('changes after saving a profile stay on that site, also after a restart', async () => {
        expect(byId('siteProfileNote').textContent).toBe(SITE + ' uses your general settings.');
        byId('siteProfileCreate').click();
        await flush();
        await choose('defaultSpeed', '1.5');
        expect(sync.defaultSpeed).toBe('1.0');
        expect(local.defaultSpeed).toBeUndefined();
        expect(local.siteProfiles[SITE]).toMatchObject({
            enabled: true, settings: { defaultSpeed: '1.5', voice: 'af_sarah' },
        });
        expect(JSON.stringify(local)).not.toMatch(/story|id=7/);

        await openPopup();
        expect(byId('defaultSpeed').value).toBe('1.5');
        await openPopup('https://other.example.com/');
        expect(byId('defaultSpeed').value).toBe('1.0');
        await choose('defaultSpeed', '2.0');
        expect(sync.defaultSpeed).toBe('2.0');
        expect(local.siteProfiles[SITE].settings.defaultSpeed).toBe('1.5');
    });

    test('backend, theme and reader choices stay general while a profile is edited', async () => {
        await popup.createSiteProfile();
        byId('continuousReader').click();
        await flush();
        expect(sync.continuousReader).toBe(true);
        expect(sync.ttsBackend).toBe('fastapi');
        expect(Object.keys(local.siteProfiles[SITE].settings)).not.toEqual(
            expect.arrayContaining(['ttsBackend']));
        expect(local.siteProfiles[SITE].settings.apiUrl).toBeUndefined();
    });

    test('turning a profile off shows the general settings, and on brings it back', async () => {
        await popup.createSiteProfile();
        await choose('defaultSpeed', '1.5');
        byId('siteProfileEnabled').click();
        await flush();
        expect(byId('defaultSpeed').value).toBe('1.0');
        expect(byId('siteProfileNote').textContent).toMatch(/is off/);
        await choose('defaultSpeed', '1.25');
        expect(sync.defaultSpeed).toBe('1.25');
        byId('siteProfileEnabled').click();
        await flush();
        expect(byId('defaultSpeed').value).toBe('1.5');
    });

    test('removing profiles, of this site and of another', async () => {
        local.siteProfiles = { 'https://b.test': { enabled: true, settings: { voice: 'af_sky' } } };
        await openPopup();
        await popup.createSiteProfile();
        await choose('defaultSpeed', '1.5');
        await popup.removeSiteProfile('https://b.test');
        expect(byId('defaultSpeed').value).toBe('1.5');
        document.querySelector('#siteProfileList button').click();
        await flush();
        expect(local.siteProfiles).toEqual({});
        expect(byId('defaultSpeed').value).toBe('1.0');
        expect(byId('siteProfileCreate').hidden).toBe(false);
    });

    test('a voice preset goes to the edited profile', async () => {
        await popup.createSiteProfile();
        await popup.applyVoicePreset(
            { id: 'p', name: 'P', backend: 'fastapi', voice: 'af_bella', speed: '1.25' });
        expect(local.siteProfiles[SITE].settings).toMatchObject({ voice: 'af_bella', defaultSpeed: '1.25' });
        expect(sync).toMatchObject({ voice: 'af_sarah', defaultSpeed: '1.0' });
    });

    test('a failed write is reported', async () => {
        browser.storage.local.set.mockRejectedValue(new Error('disk full'));
        expect(await popup.createSiteProfile()).toBe(false);
        expect(byId('siteProfileStatus').textContent).toContain('disk full');
        await choose('defaultSpeed', '1.5');
        expect(sync.defaultSpeed).toBe('1.5');
    });

    test.each(['chrome://extensions/', ''])('no profile is offered on %s', async (url) => {
        await openPopup(url);
        expect(byId('siteProfileCreate').hidden).toBe(true);
        expect(byId('siteProfileNote').textContent).toMatch(/for web pages/);
    });
});
