/**
 * @jest-environment jsdom
 */
/** Popup About tab: version and project links (#211). */
const {
    loadPopupDom,
    createPopupModuleLoader,
    installDefaultPopupGlobals,
} = require('./popup-test-harness.js');
const pkg = require('../package.json');

const REPOSITORY = 'https://github.com/Fooftilly/kokoro-extension';

describe('popup About tab (#211)', () => {
    let harness;

    beforeEach(async () => {
        jest.resetModules();
        loadPopupDom();
        installDefaultPopupGlobals({ manifestVersion: '9.8.7' });
        harness = createPopupModuleLoader();
        harness.loadPopupModule();
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await new Promise(resolve => setTimeout(resolve, 0));
    });

    afterEach(() => harness.detachDocumentListeners());

    test('shows the installed version, not a second hardcoded one', () => {
        expect(document.getElementById('aboutVersion').textContent).toBe('9.8.7');
        expect(document.getElementById('version').textContent).toBe('v9.8.7');
    });

    test('has labelled links that open in a new tab only on click', () => {
        const links = [...document.querySelectorAll('#about a')];
        expect(links.map(link => [link.textContent, link.href])).toEqual([
            ['Source code', REPOSITORY],
            ['Report a bug', REPOSITORY + '/issues/new?template=bug-report.yml'],
            ['Request a feature', REPOSITORY + '/issues/new?template=feature-request.yml'],
            ['Release history', REPOSITORY + '/releases'],
        ]);
        for (const link of links) {
            expect(link.target).toBe('_blank');
            expect(link.rel).toBe('noopener noreferrer');
        }
        document.getElementById('tab-about').click();
        expect(document.getElementById('about').hidden).toBe(false);
        expect(document.getElementById('general').hidden).toBe(true);
        expect(browser.tabs.create).not.toHaveBeenCalled();
        expect(JSON.stringify(fetch.mock.calls)).not.toContain('github');
    });

    test('the issue templates behind the links exist', () => {
        const fs = require('node:fs');
        for (const name of ['bug-report', 'feature-request']) {
            expect(fs.existsSync(`${__dirname}/../.github/ISSUE_TEMPLATE/${name}.yml`)).toBe(true);
        }
        expect(pkg.homepage).toContain(REPOSITORY);
    });
});
