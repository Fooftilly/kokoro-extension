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
        delete global.confirm;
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
        global.confirm = jest.fn(() => true);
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

    test('Test pronunciation opens the player with rewritten sample on the active backend', async () => {
        await Promise.resolve();
        document.getElementById('pronunciationPreviewInput').value = 'Hegel argued that.';
        const ok = await popup.testPronunciationWithActiveBackend();
        expect(ok).toBe(true);
        expect(browser.storage.local.set).toHaveBeenCalled();
        const pending = browser.storage.local.set.mock.calls
            .map((args) => args[0])
            .find((obj) => obj && obj.pendingText);
        expect(pending.pendingText).toBe('hay gel argued that.');
        expect(pending.pendingTtsBackend).toBe('fastapi');
        expect(pending.pendingTitle).toMatch(/Pronunciation test/i);
        expect(browser.tabs.sendMessage).toHaveBeenCalledWith(
            1, { action: 'SHOW_PLAYER', mode: 'popup' });
        expect(document.getElementById('pronunciationTestStatus').textContent)
            .toMatch(/Player opened|ONNX|FastAPI|MediaPipe/i);
    });

    test('import replaces rules only after confirmation', async () => {
        const json = JSON.stringify({
            version: 1,
            rules: [
                {
                    match: 'AI',
                    replacement: 'A I',
                    enabled: true,
                    caseSensitive: true,
                    wordBoundary: true,
                },
            ],
        });
        const ok = await popup.importPronunciationJsonText(json);
        expect(ok).toBe(true);
        expect(global.confirm).toHaveBeenCalled();
        expect(popup.getPronunciationRulesForTests().map((r) => r.match)).toEqual(['AI']);
        expect(document.getElementById('pronunciationRuleList').textContent).toMatch(/AI/);
    });

    test('ONNX backend note discloses fail-closed dictionary gating', () => {
        popup.refreshPronunciationBackendNote('onnx');
        expect(document.getElementById('pronunciationBackendNote').textContent)
            .toMatch(/fails? closed|CMUdict|dictionary/i);
    });
});
