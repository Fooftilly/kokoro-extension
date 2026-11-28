/**
 * Shared entire-document export caps (#197).
 * Kept separate from audio-export.js so reader collection can enforce budgets
 * without coupling the document reader to overlay packaging helpers.
 */

export const DOCUMENT_EXPORT_LIMITS = Object.freeze({
    MAX_SENTENCES: 500,
    MAX_CHARS: 120_000,
    MAX_CHAPTERS: 100,
});

/**
 * Running raw-text budget for reader chapter collection. Throws before the
 * caller appends `nextChars` when the document would exceed MAX_CHARS.
 */
export function assertDocumentCollectionBudget(currentChars, nextChars = 0) {
    const current = Number.isFinite(currentChars) ? currentChars : 0;
    const next = Number.isFinite(nextChars) ? nextChars : 0;
    if (current + next > DOCUMENT_EXPORT_LIMITS.MAX_CHARS) {
        throw new RangeError(
            'Export exceeds the ' + DOCUMENT_EXPORT_LIMITS.MAX_CHARS +
            '-character length limit; choose a smaller scope');
    }
    return current + next;
}
