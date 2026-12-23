/** @jest-environment jsdom */
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '../pronunciation-import.html'), 'utf8');

describe('pronunciation dictionary import page (#200)', () => {
    let status;

    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML = html.match(/<body>([\s\S]*)<\/body>/)[1];
        document.querySelectorAll('script').forEach((script) => script.remove());
        global.TextEncoder = require('node:util').TextEncoder;
        global.browser = { storage: { sync: { set: jest.fn(async () => {}) } } };
        global.confirm = jest.fn(() => true);
        global.KokoroPronunciationDictionary = require('../pronunciation-dictionary.js');
        require('../pronunciation-import.js');
        status = document.getElementById('pronunciationImportStatus');
    });

    afterEach(() => { delete global.confirm; });

    async function choose(content) {
        const input = document.getElementById('pronunciationImportFile');
        const text = typeof content === 'string' ? content : JSON.stringify(content);
        Object.defineProperty(input, 'files', {
            configurable: true, value: [{ text: async () => text }],
        });
        input.dispatchEvent(new Event('change'));
        for (let i = 0; i < 20 && !status.textContent; i++) await Promise.resolve();
    }

    const oneRule = { version: 1, rules: [{ match: 'AI', replacement: 'A I' }] };

    test('saves the rules of the chosen file after confirmation', async () => {
        await choose(oneRule);
        expect(global.confirm).toHaveBeenCalledTimes(1);
        expect(browser.storage.sync.set).toHaveBeenCalledWith({
            customPronunciations: expect.objectContaining({
                version: 1,
                rules: [expect.objectContaining({ match: 'AI', replacement: 'A I' })],
            }),
        });
        expect(status.textContent).toMatch(/Imported 1 rule/);
    });

    test('keeps the current dictionary when the user cancels', async () => {
        global.confirm.mockReturnValue(false);
        await choose(oneRule);
        expect(browser.storage.sync.set).not.toHaveBeenCalled();
        expect(status.textContent).toBe('Import cancelled.');
    });

    test.each([
        ['is not JSON', 'not json', /\S/],
        ['is too large for sync storage', { rules: Array.from({ length: 60 }, (_, i) => (
            { match: 'word' + i, replacement: 'x'.repeat(200) })) }, /too large/],
    ])('refuses a file that %s', async (_name, content, message) => {
        await choose(content);
        expect(global.confirm).not.toHaveBeenCalled();
        expect(browser.storage.sync.set).not.toHaveBeenCalled();
        expect(status.textContent).toMatch(message);
    });

    test('reports a failed save', async () => {
        browser.storage.sync.set.mockRejectedValueOnce(new Error('quota exceeded'));
        await choose(oneRule);
        expect(status.textContent).toMatch(/quota exceeded/);
    });
});
