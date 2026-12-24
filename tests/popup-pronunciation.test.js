/**
 * @jest-environment jsdom
 *
 * Popup pronunciation dictionary editor (#200).
 */

const {
    loadPopupDom,
    createPopupModuleLoader,
    installDefaultPopupGlobals,
} = require('./popup-test-harness.js');

describe('popup pronunciation dictionary (#200)', () => {
    let popup;
    let harness;

    afterEach(() => {
        harness.detachDocumentListeners();
    });

    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        loadPopupDom();
        installDefaultPopupGlobals({
            syncOverrides: {
                customPronunciations: {
                    version: 1,
                    rules: [
                        {
                            id: 'r_hegel',
                            match: 'Hegel',
                            replacement: 'hay gel',
                            enabled: true,
                            caseSensitive: false,
                            wordBoundary: true,
                        },
                    ],
                },
            },
        });
        harness = createPopupModuleLoader();
        popup = harness.loadPopupModule();
        document.dispatchEvent(new Event('DOMContentLoaded'));
    });

    test('restoreOptions loads rules into the Pronunciation tab list', async () => {
        await Promise.resolve();
        await Promise.resolve();
        const list = document.getElementById('pronunciationRuleList');
        expect(list.textContent).toMatch(/Hegel/);
        expect(list.textContent).toMatch(/hay gel/);
        expect(popup.getPronunciationRulesForTests()).toHaveLength(1);
        expect(document.getElementById('pronunciationBackendNote').textContent)
            .toMatch(/FastAPI|server/i);
    });

    test('saving a rule persists versioned customPronunciations', async () => {
        document.getElementById('pronunciationMatch').value = 'SQL';
        document.getElementById('pronunciationReplacement').value = 'sequel';
        document.getElementById('pronunciationEnabled').checked = true;
        document.getElementById('pronunciationCaseSensitive').checked = true;
        document.getElementById('pronunciationWordBoundary').checked = true;

        const ok = await popup.savePronunciationRuleFromEditor();
        expect(ok).toBe(true);
        expect(browser.storage.sync.set).toHaveBeenCalled();
        const payload = browser.storage.sync.set.mock.calls
            .map((args) => args[0])
            .find((obj) => obj && obj.customPronunciations);
        expect(payload.customPronunciations.version).toBe(1);
        expect(payload.customPronunciations.rules.some((r) => r.match === 'SQL')).toBe(true);
        expect(document.getElementById('pronunciationRuleList').textContent).toMatch(/SQL/);
    });

    test('preview rewrites sample text with enabled rules', async () => {
        await Promise.resolve();
        document.getElementById('pronunciationPreviewInput').value = 'Hegel argued that.';
        popup.updatePronunciationPreview();
        expect(document.getElementById('pronunciationPreviewOutput').textContent)
            .toBe('hay gel argued that.');
    });

    test('Test pronunciation opens the player with the original sample on the active backend', async () => {
        await Promise.resolve();
        document.getElementById('pronunciationPreviewInput').value = 'Hegel argued that.';
        const ok = await popup.testPronunciationWithActiveBackend();
        expect(ok).toBe(true);
        const { reading: pending } = browser.runtime.sendMessage.mock.calls
            .map(([message]) => message)
            .find(({ action }) => action === 'SHOW_PLAYER_IN_TAB');
        expect(browser.storage.local.set).not.toHaveBeenCalledWith(
            expect.objectContaining({ pendingText: expect.anything() }));
        // The player applies the dictionary itself; rewriting here would apply it twice.
        expect(pending.pendingText).toBe('Hegel argued that.');
        expect(pending.pendingContent).toEqual([{ type: 'text', content: 'Hegel argued that.' }]);
        expect(pending.pendingCustomPronunciations.rules.map((r) => r.match)).toEqual(['Hegel']);
        expect(pending.pendingTtsBackend).toBe('fastapi');
        expect(pending.pendingTitle).toMatch(/Pronunciation test/i);
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
            { action: 'SHOW_PLAYER_IN_TAB', tabId: 1, reading: pending });
        expect(document.getElementById('pronunciationTestStatus').textContent)
            .toMatch(/Player opened|ONNX|FastAPI|MediaPipe/i);
    });

    test('popup.html declares UTF-8, so arrows and dashes are not garbled', () => {
        const html = require('fs').readFileSync(
            require('path').join(__dirname, '../popup.html'), 'utf8');
        expect(html).toMatch(/<head>\s*<meta charset="UTF-8">/);
    });

    test('Import JSON opens the import page, because a file picker closes the popup in Firefox', () => {
        expect(document.querySelector('input[type="file"]')).toBeNull();
        document.getElementById('pronunciationImportBtn').click();
        expect(browser.tabs.create).toHaveBeenCalledWith({ url: 'pronunciation-import.html' });
    });

    test('a rejected save keeps the previous rules and reports the error', async () => {
        await Promise.resolve();
        await Promise.resolve();
        browser.storage.sync.set.mockRejectedValueOnce(new Error('QUOTA_BYTES_PER_ITEM quota exceeded'));
        document.getElementById('pronunciationMatch').value = 'SQL';
        document.getElementById('pronunciationReplacement').value = 'sequel';
        expect(await popup.savePronunciationRuleFromEditor()).toBe(false);
        expect(popup.getPronunciationRulesForTests().map((r) => r.match)).toEqual(['Hegel']);
        expect(document.getElementById('pronunciationEditorStatus').textContent).toMatch(/quota/i);
        // The typed rule stays in the editor so it can be shortened and saved again.
        expect(document.getElementById('pronunciationMatch').value).toBe('SQL');
    });

    test('a rule that makes the dictionary too large for sync storage is refused', async () => {
        const rules = Array.from({ length: 60 }, (_, i) => (
            { id: 'r' + i, match: 'word' + i, replacement: 'x'.repeat(200), enabled: true }));
        await Promise.resolve();
        await Promise.resolve();
        popup.setPronunciationRulesForTests(rules);
        browser.storage.sync.set.mockClear();
        document.getElementById('pronunciationMatch').value = 'SQL';
        document.getElementById('pronunciationReplacement').value = 'sequel';
        expect(await popup.savePronunciationRuleFromEditor()).toBe(false);
        expect(browser.storage.sync.set).not.toHaveBeenCalled();
        expect(popup.getPronunciationRulesForTests()).toHaveLength(60);
        expect(document.getElementById('pronunciationEditorStatus').textContent).toMatch(/too large/);
    });

    test('changes made in quick succession are all kept', async () => {
        await Promise.resolve();
        await Promise.resolve();
        const add = (match) => {
            document.getElementById('pronunciationMatch').value = match;
            document.getElementById('pronunciationReplacement').value = match + ' spoken';
            return popup.savePronunciationRuleFromEditor();
        };
        await Promise.all([add('SQL'), add('GIF')]);
        const stored = browser.storage.sync.set.mock.lastCall[0].customPronunciations.rules;
        expect(stored.map((r) => r.match)).toEqual(['Hegel', 'SQL', 'GIF']);
    });

    test('saving other settings does not write the dictionary', async () => {
        await popup.saveOptions();
        const general = browser.storage.sync.set.mock.calls.map(([value]) => value)
            .filter((value) => 'ttsBackend' in value);
        expect(general.length).toBeGreaterThan(0);
        for (const value of general) expect(value).not.toHaveProperty('customPronunciations');
    });

    test('ONNX backend note discloses fail-closed dictionary gating', () => {
        popup.refreshPronunciationBackendNote('onnx');
        expect(document.getElementById('pronunciationBackendNote').textContent)
            .toMatch(/fails? closed|CMUdict|dictionary/i);
    });
});
