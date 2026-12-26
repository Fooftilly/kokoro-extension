/**
 * @jest-environment jsdom
 */
/**
 * #199 page spoken-sentence highlight helpers.
 */
const {
    HIGHLIGHT_NAME,
    HIGHLIGHT_LAYER_ID,
    HIGHLIGHT_STYLE_ID,
    OWNER_ATTR,
    normalizePageText,
    findUniqueTextEntry,
    findSentenceRangeInElement,
    cssHighlightApiAvailable,
    intersectClientRects,
    clipClientRectsToVisible,
    applySpokenHighlight,
    applySpokenWord,
    findSentenceInElement,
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

    function stubViewport(width = 800, height = 600) {
        Object.defineProperty(document.defaultView, 'innerWidth', {
            configurable: true, value: width,
        });
        Object.defineProperty(document.defaultView, 'innerHeight', {
            configurable: true, value: height,
        });
    }

    function stubPanelBox(panel, box) {
        panel.getBoundingClientRect = () => ({ ...box, toJSON() { return this; } });
    }

    function stubPanelOverflow(panel, overflow) {
        const view = document.defaultView;
        const originalGcs = view.getComputedStyle;
        view.getComputedStyle = (el) => (el === panel
            ? overflow
            : originalGcs.call(view, el));
        return () => { view.getComputedStyle = originalGcs; };
    }

    function clientRect(top, left, width, height) {
        return {
            top, left, width, height,
            bottom: top + height, right: left + width,
            toJSON() { return this; },
        };
    }

    function withMockRaf(run) {
        const rafCallbacks = [];
        const view = document.defaultView;
        const originalRaf = view.requestAnimationFrame;
        view.requestAnimationFrame = (cb) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        };
        try {
            return run(rafCallbacks, view);
        } finally {
            view.requestAnimationFrame = originalRaf;
            clearSpokenHighlight(document);
        }
    }

    function stubMovingRange(element, needle, initialTop) {
        const range = findSentenceRangeInElement(element, needle);
        let top = initialTop;
        range.getClientRects = () => [clientRect(top, 10, 50, 12)];
        return {
            range,
            setTop(next) { top = next; },
        };
    }

    function createCssHighlightGlobals(registry) {
        return {
            Highlight: jest.fn(function HighlightCtor(innerRange) {
                this.range = innerRange;
            }),
            CSS: {
                highlights: {
                    set: jest.fn((name, value) => registry.set(name, value)),
                    get: jest.fn((name) => registry.get(name)),
                    delete: jest.fn((name) => registry.delete(name)),
                },
            },
        };
    }

    function expectGeneratedHighlightName(name) {
        expect(name).toMatch(new RegExp(`^${HIGHLIGHT_NAME}-\\d+$`));
    }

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

    test('findSentenceRangeInElement never spans a nested list', () => {
        document.body.innerHTML = '<ul><li>First part.<div>Choose' +
            '<ul><li>Nested item.</li></ul> carefully.</div></li></ul>';
        const item = document.querySelector('li');
        expect(findSentenceRangeInElement(item, 'Choose carefully.')).toBeNull();
        expect(findSentenceRangeInElement(item, 'Nested item.')).toBeNull();
        expect(findSentenceRangeInElement(item, 'First part.').toString()).toBe('First part.');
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
            expect(cssHighlightApiAvailable(globalThis)).toBe(false);

            globalThis.CSS = { highlights: { set() {}, get() {}, delete() {} } };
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
        const get = jest.fn();
        const HighlightCtor = jest.fn(function Highlight() {});
        const result = applySpokenHighlight(document, range, {
            Highlight: HighlightCtor,
            CSS: { highlights: { set, get, delete: del } },
        });
        expect(result.mode).toBe('css-highlight');
        expect(HighlightCtor).toHaveBeenCalled();
        expect(set).toHaveBeenCalledWith(expect.any(String), expect.any(Object));
        const generatedName = set.mock.calls[0][0];
        expectGeneratedHighlightName(generatedName);
        expect(document.getElementById(HIGHLIGHT_LAYER_ID)).toBeNull();
        const style = document.getElementById(HIGHLIGHT_STYLE_ID);
        expect(style.textContent).toContain(`::highlight(${generatedName})`);
        expect(style.textContent).not.toContain(HIGHLIGHT_LAYER_ID);
    });

    test('CSS highlight cleanup deletes only the exact object registered by the extension', () => {
        document.body.innerHTML = '<p id="p">CSS cleanup sentence.</p>';
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'CSS cleanup sentence.');
        const registry = new Map();
        const globals = createCssHighlightGlobals(registry);

        applySpokenHighlight(document, range, globals);
        const [[name, highlight]] = Array.from(registry.entries());
        expectGeneratedHighlightName(name);
        expect(highlight).toBeTruthy();

        clearSpokenHighlight(document, globals);
        expect(globals.CSS.highlights.get).toHaveBeenCalledWith(name);
        expect(globals.CSS.highlights.delete).toHaveBeenCalledWith(name);
        expect(registry.has(name)).toBe(false);
    });

    test('the spoken word is marked on top of the sentence, and goes with it (#415)', () => {
        document.body.innerHTML = '<p id="p">Before. The  <b>Dr. Sm</b>ith\n <a>pays</a>.<br>After.</p>';
        const sentence = 'The Dr. Smith pays.';
        const rangeOf = findSentenceInElement(document.getElementById('p'), sentence);
        const registry = new Map();
        const globals = createCssHighlightGlobals(registry);
        const word = (text) => rangeOf(sentence.indexOf(text), sentence.indexOf(text) + text.length);
        const marks = () => [...registry.values()].map(({ range }) => range.toString());

        applySpokenWord(word('Smith'), globals); // no sentence is marked yet
        expect(registry.size).toBe(0);
        applySpokenHighlight(document, rangeOf(), globals);
        applySpokenWord(word('Smith'), globals);
        expect(marks()).toEqual(['The  Dr. Smith\n pays.', 'Smith']);
        expect([...registry.values()][1].priority).toBe(1);
        const style = document.getElementById(HIGHLIGHT_STYLE_ID).textContent;
        for (const name of registry.keys()) expect(style).toContain(`::highlight(${name})`);
        applySpokenWord(word('pays.'), globals);
        expect(marks()[1]).toBe('pays.');
        expect(rangeOf(0, 500)).toBeNull();
        applySpokenWord(null, globals);
        expect(marks()).toHaveLength(1);
        applySpokenWord(word('The'), globals);
        clearSpokenHighlight(document, globals);
        expect(registry.size).toBe(0);
    });

    test('CSS highlight registration skips generated names already present in the registry', () => {
        document.body.innerHTML = '<p id="p">Generated name collision sentence.</p>';
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Generated name collision sentence.');
        const occupied = { owner: 'page-collision' };
        const registry = new Map([
            [`${HIGHLIGHT_NAME}-1`, occupied],
        ]);
        const globals = createCssHighlightGlobals(registry);

        applySpokenHighlight(document, range, globals);

        expect(registry.get(`${HIGHLIGHT_NAME}-1`)).toBe(occupied);
        const names = Array.from(registry.keys());
        expect(names).toContain(`${HIGHLIGHT_NAME}-1`);
        const generatedName = names.find((name) => name !== `${HIGHLIGHT_NAME}-1`);
        expectGeneratedHighlightName(generatedName);
        expect(generatedName).not.toBe(`${HIGHLIGHT_NAME}-1`);
    });

    test('CSS highlight cleanup leaves pre-existing and externally replaced registry entries intact', () => {
        document.body.innerHTML = '<p id="p">Registry collision sentence.</p>';
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Registry collision sentence.');
        const registry = new Map([
            [HIGHLIGHT_NAME, { owner: 'page' }],
        ]);
        const globals = createCssHighlightGlobals(registry);

        applySpokenHighlight(document, range, globals);
        expect(registry.get(HIGHLIGHT_NAME)).toEqual({ owner: 'page' });
        const ownedEntry = Array.from(registry.entries()).find(
            ([name]) => name !== HIGHLIGHT_NAME);
        expect(ownedEntry).toBeTruthy();

        const [ownedName] = ownedEntry;
        const replaced = { owner: 'external-replacement' };
        registry.set(ownedName, replaced);
        clearSpokenHighlight(document, globals);

        expect(globals.CSS.highlights.delete).not.toHaveBeenCalled();
        expect(registry.get(HIGHLIGHT_NAME)).toEqual({ owner: 'page' });
        expect(registry.get(ownedName)).toBe(replaced);
    });

    test('repeated CSS highlighting cleans up the previous owned entry and keeps the latest one', () => {
        document.body.innerHTML = '<p id="p">Repeat CSS sentence.</p>';
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Repeat CSS sentence.');
        const registry = new Map();
        const globals = createCssHighlightGlobals(registry);

        applySpokenHighlight(document, range, globals);
        const [firstName] = Array.from(registry.keys());

        applySpokenHighlight(document, range, globals);
        const names = Array.from(registry.keys());
        expect(names).toHaveLength(1);
        expect(names[0]).not.toBe(firstName);
        expect(globals.CSS.highlights.delete).toHaveBeenCalledWith(firstName);
    });

    test('CSS highlight mode does not adopt a pre-marked style node', () => {
        document.body.innerHTML = `
            <style id="${HIGHLIGHT_STYLE_ID}" ${OWNER_ATTR}="1">site style</style>
            <p id="p">Pre-marked ownership sentence.</p>`;
        const siteStyle = document.getElementById(HIGHLIGHT_STYLE_ID);
        const styleRemoveSpy = jest.spyOn(siteStyle, 'remove');
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Pre-marked ownership sentence.');

        const cssBlocked = applySpokenHighlight(document, range, createCssHighlightGlobals(new Map()));
        expect(cssBlocked.mode).toBe('none');
        expect(siteStyle.textContent).toBe('site style');

        clearSpokenHighlight(document);
        expect(styleRemoveSpy).not.toHaveBeenCalled();
        expect(document.getElementById(HIGHLIGHT_STYLE_ID)).toBe(siteStyle);
        styleRemoveSpy.mockRestore();
    });

    test('CSS highlight mode does not restyle a same-ID page layer', () => {
        document.body.innerHTML = `
            <p id="p">Layer collision sentence.</p>
            <div id="${HIGHLIGHT_LAYER_ID}" ${OWNER_ATTR}="1"><span>site layer</span></div>`;
        const siteLayer = document.getElementById(HIGHLIGHT_LAYER_ID);
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Layer collision sentence.');

        const result = applySpokenHighlight(document, range, createCssHighlightGlobals(new Map()));
        expect(result.mode).toBe('css-highlight');
        expect(document.getElementById(HIGHLIGHT_LAYER_ID)).toBe(siteLayer);
        expect(siteLayer.getAttribute('style')).toBeNull();
        expect(siteLayer.firstElementChild.getAttribute('style')).toBeNull();
        const style = document.getElementById(HIGHLIGHT_STYLE_ID);
        expect(style.textContent).not.toContain(HIGHLIGHT_LAYER_ID);
    });

    test('rect-overlay mode does not adopt a pre-marked layer node', () => {
        document.body.innerHTML = `
            <p id="p">Pre-marked ownership sentence.</p>
            <div id="${HIGHLIGHT_LAYER_ID}" ${OWNER_ATTR}="1">site layer</div>`;
        const siteLayer = document.getElementById(HIGHLIGHT_LAYER_ID);
        const layerRemoveSpy = jest.spyOn(siteLayer, 'remove');
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Pre-marked ownership sentence.');
        range.getClientRects = () => [clientRect(10, 20, 40, 12)];

        const overlayBlocked = applySpokenHighlight(document, range, {
            Highlight: undefined,
            CSS: {},
        });
        expect(overlayBlocked.mode).toBe('none');
        expect(siteLayer.textContent).toBe('site layer');

        clearSpokenHighlight(document);
        expect(layerRemoveSpy).not.toHaveBeenCalled();
        expect(document.getElementById(HIGHLIGHT_LAYER_ID)).toBe(siteLayer);
        layerRemoveSpy.mockRestore();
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
        const get = jest.fn();
        // Never applied a highlight — must not touch page markup or registry.
        clearSpokenHighlight(document, { CSS: { highlights: { get, delete: del } } });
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
        clearSpokenHighlight(document, { CSS: { highlights: { get, delete: del } } });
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
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Clipped spoken sentence.');
        stubViewport();
        stubPanelBox(panel, {
            top: 100, left: 10, bottom: 140, right: 110, width: 100, height: 40,
        });
        const restore = stubPanelOverflow(panel, {
            overflow: 'auto', overflowX: 'auto', overflowY: 'auto',
        });
        try {
            // Fully outside the overflow panel → suppressed.
            expect(clipClientRectsToVisible(
                document, range, [clientRect(200, 20, 60, 20)])).toEqual([]);
            // Partially visible inside panel → clipped to intersection.
            const partial = clipClientRectsToVisible(
                document, range, [clientRect(90, 20, 60, 40)]);
            expect(partial).toHaveLength(1);
            expect(partial[0]).toEqual(expect.objectContaining({
                top: 100, left: 20, bottom: 130, right: 80,
            }));
            expect(intersectClientRects(
                { top: 0, left: 0, bottom: 10, right: 10 },
                { top: 20, left: 20, bottom: 30, right: 30 },
            )).toBeNull();
        } finally {
            restore();
        }
    });

    test('visibleClipForRange clips only axes that the ancestor clips', () => {
        document.body.innerHTML = `
            <div id="panel" style="overflow-x:clip; overflow-y:visible; width:80px;">
              <p id="p">Axis clipped spoken sentence.</p>
            </div>`;
        const panel = document.getElementById('panel');
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Axis clipped spoken sentence.');
        stubViewport();
        stubPanelBox(panel, {
            top: 50, left: 10, bottom: 90, right: 90, width: 80, height: 40,
        });
        const restore = stubPanelOverflow(panel, {
            overflow: '', overflowX: 'clip', overflowY: 'visible',
        });
        try {
            // Below the panel box but inside viewport — overflow-y:visible keeps it.
            const vertical = clipClientRectsToVisible(
                document, range, [clientRect(120, 20, 50, 20)]);
            expect(vertical).toHaveLength(1);
            expect(vertical[0]).toEqual(expect.objectContaining({
                top: 120, left: 20, bottom: 140, right: 70,
            }));
            // Outside the panel horizontally — overflow-x:clip suppresses it.
            expect(clipClientRectsToVisible(
                document, range, [clientRect(60, 120, 40, 20)])).toEqual([]);
        } finally {
            restore();
        }
    });

    test('rect-overlay recomputes fixed positions on scroll', () => {
        document.body.innerHTML = '<p id="p">Scrollable spoken sentence.</p>';
        const moving = stubMovingRange(
            document.getElementById('p'), 'Scrollable spoken sentence.', 40);
        withMockRaf((rafCallbacks, view) => {
            applySpokenHighlight(document, moving.range, {
                Highlight: undefined, CSS: {},
            });
            const layer = document.getElementById(HIGHLIGHT_LAYER_ID);
            expect(layer.children[0].style.top).toBe('40px');
            moving.setTop(12);
            view.dispatchEvent(new Event('scroll'));
            expect(rafCallbacks.length).toBe(1);
            rafCallbacks[0]();
            expect(layer.children[0].style.top).toBe('12px');
        });
    });

    test('rect-overlay recomputes when ResizeObserver fires without scroll', () => {
        document.body.innerHTML = '<p id="p">Resize spoken sentence.</p>';
        const moving = stubMovingRange(
            document.getElementById('p'), 'Resize spoken sentence.', 40);
        let observerCb = null;
        const view = document.defaultView;
        const OriginalRO = view.ResizeObserver;
        view.ResizeObserver = class MockResizeObserver {
            constructor(cb) { observerCb = cb; }
            observe() { /* tracked via observerCb */ }
            disconnect() { observerCb = null; }
        };
        try {
            withMockRaf((rafCallbacks) => {
                applySpokenHighlight(document, moving.range, {
                    Highlight: undefined, CSS: {},
                });
                const layer = document.getElementById(HIGHLIGHT_LAYER_ID);
                expect(layer.children[0].style.top).toBe('40px');
                expect(typeof observerCb).toBe('function');
                moving.setTop(22);
                observerCb([]);
                expect(rafCallbacks.length).toBe(1);
                rafCallbacks[0]();
                expect(layer.children[0].style.top).toBe('22px');
            });
        } finally {
            view.ResizeObserver = OriginalRO;
        }
    });

    test('refreshSpokenHighlightGeometry repaints without a new apply call', () => {
        document.body.innerHTML = '<p id="p">Geometry refresh spoken sentence.</p>';
        const moving = stubMovingRange(
            document.getElementById('p'), 'Geometry refresh spoken sentence.', 40);
        withMockRaf((rafCallbacks) => {
            applySpokenHighlight(document, moving.range, {
                Highlight: undefined, CSS: {},
            });
            const layer = document.getElementById(HIGHLIGHT_LAYER_ID);
            expect(layer.children[0].style.top).toBe('40px');
            moving.setTop(18);
            refreshSpokenHighlightGeometry();
            expect(rafCallbacks.length).toBe(1);
            rafCallbacks[0]();
            expect(layer.children[0].style.top).toBe('18px');
        });
    });

    test('initially clipped range keeps listeners and paints after scroll-into-view', () => {
        document.body.innerHTML = '<p id="p">Offscreen spoken sentence.</p>';
        stubViewport();
        const range = findSentenceRangeInElement(
            document.getElementById('p'), 'Offscreen spoken sentence.');
        let top = 900; // fully below the viewport on first paint
        range.getClientRects = () => [clientRect(top, 10, 80, 14)];
        withMockRaf((rafCallbacks, view) => {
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
        });
    });
});
