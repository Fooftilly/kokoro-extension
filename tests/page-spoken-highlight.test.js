/**
 * @jest-environment jsdom
 */
/**
 * #199 page spoken-sentence highlight helpers.
 */
const {
    HIGHLIGHT_NAME,
    HIGHLIGHT_LAYER_ID,
    normalizePageText,
    findUniqueTextEntry,
    findSentenceRangeInElement,
    cssHighlightApiAvailable,
    applySpokenHighlight,
    clearSpokenHighlight,
} = require('../page-spoken-highlight.js');

describe('page-spoken-highlight helpers (#199)', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        clearSpokenHighlight(document);
    });

    afterEach(() => {
        clearSpokenHighlight(document);
    });

    test('normalizePageText collapses whitespace', () => {
        expect(normalizePageText('  Hello\n  world  ')).toBe('Hello world');
        expect(normalizePageText(null)).toBe('');
    });

    test('findUniqueTextEntry uses block context and refuses duplicates', () => {
        const entries = [
            { element: { id: 'a' }, text: 'This container weighed 5 kg yesterday.' },
            { element: { id: 'b' }, text: 'The second container weighed 5 kg today.' },
            { element: { id: 'c' }, text: 'The parcel weighed 5 kg.' },
            { element: { id: 'd' }, text: 'The parcel weighed 5 kg.' },
        ];
        expect(findUniqueTextEntry(entries, '5 kg',
            'The second container weighed 5 kg today.').element.id).toBe('b');
        expect(findUniqueTextEntry(entries, 'The parcel weighed 5 kg.',
            'The parcel weighed 5 kg.')).toBeNull();
        expect(findUniqueTextEntry(entries, 'Yes', 'Yes')).toBeNull();
    });

    test('findSentenceRangeInElement maps across inline nodes with source spelling', () => {
        document.body.innerHTML =
            '<p id="p">On Nov 8, the parcel weighed <strong>5 kg</strong>, and left.</p>';
        const p = document.getElementById('p');
        const range = findSentenceRangeInElement(
            p, 'On Nov 8, the parcel weighed 5 kg, and left.');
        expect(range).not.toBeNull();
        expect(normalizePageText(range.toString())).toBe(
            'On Nov 8, the parcel weighed 5 kg, and left.');

        // Speech-normalized text must not match the source DOM.
        expect(findSentenceRangeInElement(
            p, 'On November eighth, the parcel weighed five kilograms')).toBeNull();
    });

    test('findSentenceRangeInElement refuses ambiguous duplicates inside a block', () => {
        document.body.innerHTML = '<p id="p">Hello world. Hello world.</p>';
        expect(findSentenceRangeInElement(
            document.getElementById('p'), 'Hello world.')).toBeNull();
    });

    test('cssHighlightApiAvailable reflects Highlight + CSS.highlights', () => {
        const hadHighlight = typeof globalThis.Highlight;
        const hadCss = globalThis.CSS;
        try {
            delete globalThis.Highlight;
            expect(cssHighlightApiAvailable(globalThis)).toBe(false);

            globalThis.Highlight = function Highlight() {};
            globalThis.CSS = { highlights: { set() {}, delete() {} } };
            expect(cssHighlightApiAvailable(globalThis)).toBe(true);
        } finally {
            if (hadHighlight === 'undefined') {
                delete globalThis.Highlight;
            }
            if (hadCss === undefined) {
                delete globalThis.CSS;
            } else {
                globalThis.CSS = hadCss;
            }
        }
    });

    test('applySpokenHighlight uses CSS Highlight API when available', () => {
        document.body.innerHTML = '<p id="p">Unique spoken sentence here.</p>';
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Unique spoken sentence here.');
        const set = jest.fn();
        const del = jest.fn();
        const HighlightCtor = jest.fn(function Highlight() {});
        const result = applySpokenHighlight(document, range, {
            Highlight: HighlightCtor,
            CSS: { highlights: { set, delete: del } },
        });
        expect(result.mode).toBe('css-highlight');
        expect(HighlightCtor).toHaveBeenCalled();
        expect(set).toHaveBeenCalledWith(HIGHLIGHT_NAME, expect.any(Object));
        expect(document.getElementById(HIGHLIGHT_LAYER_ID)).toBeNull();
    });

    test('applySpokenHighlight falls back to extension-owned rect layer', () => {
        document.body.innerHTML = '<p id="p">Fallback spoken sentence.</p>';
        const p = document.getElementById('p');
        const range = findSentenceRangeInElement(p, 'Fallback spoken sentence.');
        // jsdom Range often has empty client rects — stub them.
        range.getClientRects = () => [{
            top: 10, left: 20, width: 100, height: 16,
            bottom: 26, right: 120,
            toJSON() { return this; },
        }];
        const result = applySpokenHighlight(document, range, {
            Highlight: undefined,
            CSS: {},
        });
        expect(result.mode).toBe('rect-overlay');
        const layer = document.getElementById(HIGHLIGHT_LAYER_ID);
        expect(layer).not.toBeNull();
        expect(layer.getAttribute('aria-hidden')).toBe('true');
        expect(layer.children.length).toBe(1);
        // Must not wrap or alter the paragraph markup.
        expect(p.innerHTML).toBe('Fallback spoken sentence.');
    });

    test('clearSpokenHighlight removes CSS highlight and overlay layer', () => {
        document.body.innerHTML = '<p id="p">Clear me please.</p>';
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Clear me please.');
        range.getClientRects = () => [{
            top: 1, left: 2, width: 3, height: 4,
            bottom: 5, right: 5, toJSON() { return this; },
        }];
        applySpokenHighlight(document, range, { Highlight: undefined, CSS: {} });
        expect(document.getElementById(HIGHLIGHT_LAYER_ID)).not.toBeNull();
        const del = jest.fn();
        clearSpokenHighlight(document, { CSS: { highlights: { delete: del } } });
        expect(del).toHaveBeenCalledWith(HIGHLIGHT_NAME);
        expect(document.getElementById(HIGHLIGHT_LAYER_ID)).toBeNull();
    });
});
