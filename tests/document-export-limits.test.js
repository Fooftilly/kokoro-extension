/** @jest-environment node */
import {
    toTextOnlyExportBlocks,
    blocksSpeakableCharCount,
    assertDocumentCollectionBudget,
    DOCUMENT_EXPORT_LIMITS,
    readerPendingStorageKey,
} from '../document-export-limits.js';

describe('document-export-limits', () => {
    test('readerPendingStorageKey scopes snapshots per reader session', () => {
        expect(readerPendingStorageKey('abc')).toBe('kokoroReaderPending:abc');
    });

    test('toTextOnlyExportBlocks drops fragment ids so they cannot bypass budgets', () => {
        const blocks = toTextOnlyExportBlocks([{
            type: 'text',
            content: 'Hello',
            html: '<p id="huge">Hello</p>',
            id: 'x'.repeat(50_000),
            ids: ['a'.repeat(50_000), 'b'.repeat(50_000)],
        }]);
        expect(blocks).toEqual([{
            type: 'text',
            content: 'Hello',
            html: 'Hello',
        }]);
        expect(blocksSpeakableCharCount(blocks)).toBe(5);
        expect(JSON.stringify(blocks).length).toBeLessThan(80);
    });

    test('assertDocumentCollectionBudget rejects oversize speakable text', () => {
        expect(() => assertDocumentCollectionBudget(
            DOCUMENT_EXPORT_LIMITS.MAX_CHARS - 1, 2)).toThrow(/character length/i);
    });
});
