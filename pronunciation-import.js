// Imports a pronunciation dictionary file (#200). This is a page of its own
// because Firefox closes the toolbar popup when a file picker opens, which
// discards the popup's code before it can read the file (Mozilla bug 1292701).
(function () {
    'use strict';

    const Dict = globalThis.KokoroPronunciationDictionary;
    const fileInput = document.getElementById('pronunciationImportFile');
    const status = document.getElementById('pronunciationImportStatus');

    /** @returns {Promise<string>} what happened, for the status line */
    async function importRules(text) {
        const result = Dict.importJson(text);
        if (!result.ok) return result.error;
        const payload = Dict.serializeForStorage(result.rules);
        if (!Dict.fitsSyncStorage(payload)) return Dict.TOO_LARGE_MESSAGE;
        const confirmed = globalThis.confirm(
            `Import ${result.rules.length} pronunciation rule(s)? This replaces your current dictionary.`);
        if (!confirmed) return 'Import cancelled.';
        await browser.storage.sync.set({ customPronunciations: payload });
        return `Imported ${result.rules.length} rule(s). You can close this tab.`;
    }

    fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        try {
            status.textContent = await importRules(await file.text());
        } catch (error) {
            status.textContent = 'Could not import the file: ' + (error?.message || error);
        } finally {
            // Let the same file be chosen again after it was corrected.
            fileInput.value = '';
        }
    });
})();
