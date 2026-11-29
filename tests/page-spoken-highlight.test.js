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
    intersectClientRects,
    clipClientRectsToVisible,
    applySpokenHighlight,
    clearSpokenHighlight,
    refreshSpokenHighlightGeometry,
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

    test('highlight matching refuses sentence-only fallback when block context is gone', () => {
        // Original block removed; a different paragraph still contains the sentence.
        const entries = [
            {
                element: { id: 'other' },
                text: 'Different context. The train leaves at noon.',
            },
        ];
        const source = 'The train leaves at noon.';
        const missingBlock = 'Original context. The train leaves at noon.';
        // Auto-scroll may still land on the unique remaining sentence.
        expect(findUniqueTextEntry(entries, source, missingBlock).element.id)
            .toBe('other');
        // Highlight must clear instead of painting the wrong paragraph (#199).
        expect(findUniqueTextEntry(entries, source, missingBlock, {
            requireBlockContext: true,
        })).toBeNull();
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

    test('clearSpokenHighlight removes only extension-owned layer and CSS entry', () => {
        document.body.innerHTML = `
            <p id="p">Clear me please.</p>
            <div id="${HIGHLIGHT_LAYER_ID}">site owned</div>`;
        const siteLayer = document.getElementById(HIGHLIGHT_LAYER_ID);
        const removeSpy = jest.spyOn(siteLayer, 'remove');
        const del = jest.fn();
        // Never applied a highlight — must not touch page markup or registry.
        clearSpokenHighlight(document, { CSS: { highlights: { delete: del } } });
        expect(del).not.toHaveBeenCalled();
        expect(removeSpy).not.toHaveBeenCalled();
        expect(document.getElementById(HIGHLIGHT_LAYER_ID)).toBe(siteLayer);
        expect(siteLayer.textContent).toBe('site owned');
        removeSpy.mockRestore();

        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Clear me please.');
        range.getClientRects = () => [{
            top: 1, left: 2, width: 3, height: 4,
            bottom: 5, right: 5, toJSON() { return this; },
        }];
        // Collision: page already owns the ID — paint must not hijack it.
        const collided = applySpokenHighlight(document, range, {
            Highlight: undefined, CSS: {},
        });
        expect(collided.mode).toBe('none');
        expect(siteLayer.textContent).toBe('site owned');

        siteLayer.remove();
        applySpokenHighlight(document, range, { Highlight: undefined, CSS: {} });
        const owned = document.getElementById(HIGHLIGHT_LAYER_ID);
        expect(owned).not.toBeNull();
        expect(owned.getAttribute('data-kokoro-spoken-highlight')).toBe('1');
        clearSpokenHighlight(document, { CSS: { highlights: { delete: del } } });
        expect(document.getElementById(HIGHLIGHT_LAYER_ID)).toBeNull();
        // CSS delete only when we registered a Highlight entry.
        expect(del).not.toHaveBeenCalled();
    });

    test('clipClientRectsToVisible intersects overflow ancestors and viewport', () => {
        document.body.innerHTML = `
            <div id="panel" style="overflow:auto; width:100px; height:40px;">
              <p id="p">Clipped spoken sentence.</p>
            </div>`;
        const panel = document.getElementById('panel');
        const p = document.getElementById('p');
        panel.getBoundingClientRect = () => ({
            top: 100, left: 10, bottom: 140, right: 110,
            width: 100, height: 40, toJSON() { return this; },
        });
        const range = findSentenceRangeInElement(p, 'Clipped spoken sentence.');
        Object.defineProperty(document.defaultView, 'innerWidth', {
            configurable: true, value: 800,
        });
        Object.defineProperty(document.defaultView, 'innerHeight', {
            configurable: true, value: 600,
        });
        const view = document.defaultView;
        const originalGcs = view.getComputedStyle;
        view.getComputedStyle = (el) => {
            if (el === panel) {
                return { overflow: 'auto', overflowX: 'auto', overflowY: 'auto' };
            }
            return originalGcs.call(view, el);
        };
        try {
            // Fully outside the overflow panel → suppressed.
            expect(clipClientRectsToVisible(document, range, [{
                top: 200, left: 20, bottom: 220, right: 80,
                width: 60, height: 20, toJSON() { return this; },
            }])).toEqual([]);
            // Partially visible inside panel → clipped to intersection.
            const partial = clipClientRectsToVisible(document, range, [{
                top: 90, left: 20, bottom: 130, right: 80,
                width: 60, height: 40, toJSON() { return this; },
            }]);
            expect(partial).toHaveLength(1);
            expect(partial[0]).toEqual(expect.objectContaining({
                top: 100, left: 20, bottom: 130, right: 80,
            }));
            expect(intersectClientRects(
                { top: 0, left: 0, bottom: 10, right: 10 },
                { top: 20, left: 20, bottom: 30, right: 30 },
            )).toBeNull();
        } finally {
            view.getComputedStyle = originalGcs;
        }
    });

    test('visibleClipForRange clips only axes that the ancestor clips', () => {
        document.body.innerHTML = `
            <div id="panel" style="overflow-x:clip; overflow-y:visible; width:80px;">
              <p id="p">Axis clipped spoken sentence.</p>
            </div>`;
        const panel = document.getElementById('panel');
        const p = document.getElementById('p');
        panel.getBoundingClientRect = () => ({
            top: 50, left: 10, bottom: 90, right: 90,
            width: 80, height: 40, toJSON() { return this; },
        });
        const range = findSentenceRangeInElement(p, 'Axis clipped spoken sentence.');
        Object.defineProperty(document.defaultView, 'innerWidth', {
            configurable: true, value: 800,
        });
        Object.defineProperty(document.defaultView, 'innerHeight', {
            configurable: true, value: 600,
        });
        const view = document.defaultView;
        const originalGcs = view.getComputedStyle;
        view.getComputedStyle = (el) => {
            if (el === panel) {
                return { overflow: '', overflowX: 'clip', overflowY: 'visible' };
            }
            return originalGcs.call(view, el);
        };
        try {
            // Below the panel box but inside viewport — overflow-y:visible keeps it.
            const vertical = clipClientRectsToVisible(document, range, [{
                top: 120, left: 20, bottom: 140, right: 70,
                width: 50, height: 20, toJSON() { return this; },
            }]);
            expect(vertical).toHaveLength(1);
            expect(vertical[0]).toEqual(expect.objectContaining({
                top: 120, left: 20, bottom: 140, right: 70,
            }));
            // Outside the panel horizontally — overflow-x:clip suppresses it.
            expect(clipClientRectsToVisible(document, range, [{
                top: 60, left: 120, bottom: 80, right: 160,
                width: 40, height: 20, toJSON() { return this; },
            }])).toEqual([]);
        } finally {
            view.getComputedStyle = originalGcs;
        }
    });

    test('rect-overlay recomputes fixed positions on scroll', () => {
        document.body.innerHTML = '<p id="p">Scrollable spoken sentence.</p>';
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Scrollable spoken sentence.');
        let top = 40;
        range.getClientRects = () => [{
            top, left: 10, width: 50, height: 12,
            bottom: top + 12, right: 60, toJSON() { return this; },
        }];
        const rafCallbacks = [];
        const view = document.defaultView;
        const originalRaf = view.requestAnimationFrame;
        view.requestAnimationFrame = (cb) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        };
        try {
            applySpokenHighlight(document, range, { Highlight: undefined, CSS: {} });
            const layer = document.getElementById(HIGHLIGHT_LAYER_ID);
            expect(layer.children[0].style.top).toBe('40px');
            top = 12;
            view.dispatchEvent(new Event('scroll'));
            expect(rafCallbacks.length).toBe(1);
            rafCallbacks[0]();
            expect(layer.children[0].style.top).toBe('12px');
        } finally {
            view.requestAnimationFrame = originalRaf;
            clearSpokenHighlight(document);
        }
    });

    test('refreshSpokenHighlightGeometry repaints without a new apply call', () => {
        document.body.innerHTML = '<p id="p">Geometry refresh spoken sentence.</p>';
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Geometry refresh spoken sentence.');
        let top = 40;
        range.getClientRects = () => [{
            top, left: 10, width: 50, height: 12,
            bottom: top + 12, right: 60, toJSON() { return this; },
        }];
        const rafCallbacks = [];
        const view = document.defaultView;
        const originalRaf = view.requestAnimationFrame;
        view.requestAnimationFrame = (cb) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        };
        try {
            applySpokenHighlight(document, range, { Highlight: undefined, CSS: {} });
            const layer = document.getElementById(HIGHLIGHT_LAYER_ID);
            expect(layer.children[0].style.top).toBe('40px');
            top = 18;
            refreshSpokenHighlightGeometry();
            expect(rafCallbacks.length).toBe(1);
            rafCallbacks[0]();
            expect(layer.children[0].style.top).toBe('18px');
        } finally {
            view.requestAnimationFrame = originalRaf;
            clearSpokenHighlight(document);
        }
    });

    test('initially clipped range keeps listeners and paints after scroll-into-view', () => {
        document.body.innerHTML = '<p id="p">Offscreen spoken sentence.</p>';
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Offscreen spoken sentence.');
        Object.defineProperty(document.defaultView, 'innerWidth', {
            configurable: true, value: 800,
        });
        Object.defineProperty(document.defaultView, 'innerHeight', {
            configurable: true, value: 600,
        });
        let top = 900; // fully below the viewport on first paint
        range.getClientRects = () => [{
            top, left: 10, width: 80, height: 14,
            bottom: top + 14, right: 90, toJSON() { return this; },
        }];
        const rafCallbacks = [];
        const view = document.defaultView;
        const originalRaf = view.requestAnimationFrame;
        view.requestAnimationFrame = (cb) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        };
        try {
            const first = applySpokenHighlight(document, range, {
                Highlight: undefined, CSS: {},
            });
            expect(first.mode).toBe('rect-overlay');
            expect(document.getElementById(HIGHLIGHT_LAYER_ID)).toBeNull();

            // Geometry becomes visible; scroll alone must repaint (no re-apply).
            top = 120;
            view.dispatchEvent(new Event('scroll'));
            expect(rafCallbacks.length).toBe(1);
            rafCallbacks[0]();

            const layer = document.getElementById(HIGHLIGHT_LAYER_ID);
            expect(layer).toBeTruthy();
            expect(layer.getAttribute('data-kokoro-spoken-highlight')).toBe('1');
            expect(layer.children).toHaveLength(1);
            expect(layer.children[0].style.top).toBe('120px');
        } finally {
            view.requestAnimationFrame = originalRaf;
            clearSpokenHighlight(document);
        }
    });
});
