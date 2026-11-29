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

/** Escape plain speakable text so processContent can treat it as HTML safely. */
export function escapePlainTextAsHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * Convert extracted blocks into text-only export payloads.
 * Drops images and non-speakable markup so collection budgets track speakable
 * text and the overlay never receives huge inline HTML (#197).
 */
export function toTextOnlyExportBlocks(blocks) {
    const out = [];
    for (const block of blocks || []) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'image') continue;
        const content = typeof block.content === 'string'
            ? block.content.trim()
            : '';
        if (!content) continue;
        const next = {
            type: block.type || 'text',
            content,
            html: escapePlainTextAsHtml(content),
        };
        if (Array.isArray(block.ids) && block.ids.length) next.ids = block.ids;
        if (typeof block.id === 'string') next.id = block.id;
        out.push(next);
    }
    return out;
}

/** Speakable character weight for text-only export blocks. */
export function blocksSpeakableCharCount(blocks) {
    let chars = 0;
    for (const block of blocks || []) {
        if (typeof block?.content === 'string') chars += block.content.length;
    }
    return chars;
}
