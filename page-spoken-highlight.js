/**
 * Origin-page spoken-sentence highlight helpers (#199).
 * Prefer the non-mutating CSS Highlight API; fall back to an extension-owned
 * absolute rect overlay that does not wrap page nodes or touch selection.
 */
(function (root) {
    'use strict';

    const HIGHLIGHT_NAME = 'kokoro-spoken-sentence';
    const HIGHLIGHT_LAYER_ID = 'kokoro-spoken-highlight-layer';
    const HIGHLIGHT_STYLE_ID = 'kokoro-spoken-highlight-style';

    function normalizePageText(value) {
        return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    }

    /**
     * Same unique-match policy as content.js auto-scroll: prefer a unique
     * blockText hit, otherwise an exact/substring hit on sourceText. Never
     * guess among duplicates or tiny ambiguous needles.
     */
    function findUniqueTextEntry(entries, sourceText, blockText) {
        const source = normalizePageText(sourceText);
        const block = normalizePageText(blockText);
        if (!source || !Array.isArray(entries)) return null;
        const matches = (needle, exact = false) => entries.filter(({ text }) =>
            exact ? text === needle : text.includes(needle));
        let options = block ? matches(block) : [];
        if (options.length !== 1) {
            options = matches(source, source.length < 20);
        }
        return options.length === 1 ? options[0] : null;
    }

    function collectTextNodes(root) {
        const nodes = [];
        if (!root) return nodes;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
        let node = walker.nextNode();
        while (node) {
            nodes.push(node);
            node = walker.nextNode();
        }
        return nodes;
    }

    /**
     * Build a Range for `needle` inside `element` using whitespace-normalized
     * search while preserving original DOM spelling/offsets. Refuses ambiguous
     * duplicates inside the element.
     */
    function findSentenceRangeInElement(element, needle) {
        const target = normalizePageText(needle);
        if (!element || !target) return null;

        const textNodes = collectTextNodes(element);
        if (!textNodes.length) return null;

        // Map normalized index → { node, offset in that text node }.
        let normalized = '';
        const map = [];
        let lastWasSpace = true;
        for (const node of textNodes) {
            const value = node.nodeValue || '';
            for (let i = 0; i < value.length; i++) {
                const ch = value[i];
                if (/\s/.test(ch)) {
                    if (!lastWasSpace && normalized.length) {
                        normalized += ' ';
                        map.push({ node, offset: i });
                        lastWasSpace = true;
                    }
                } else {
                    normalized += ch;
                    map.push({ node, offset: i });
                    lastWasSpace = false;
                }
            }
        }
        normalized = normalized.trimEnd();
        // trimEnd may leave trailing map entries for spaces — drop them.
        while (map.length > normalized.length) map.pop();

        const first = normalized.indexOf(target);
        if (first < 0) return null;
        const second = normalized.indexOf(target, first + 1);
        if (second >= 0) return null;

        const start = map[first];
        const end = map[first + target.length - 1];
        if (!start || !end) return null;

        const range = element.ownerDocument.createRange();
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset + 1);
        return range;
    }

    function cssHighlightApiAvailable(globalObj = globalThis) {
        return typeof globalObj?.Highlight === 'function' &&
            !!globalObj.CSS?.highlights &&
            typeof globalObj.CSS.highlights.set === 'function' &&
            typeof globalObj.CSS.highlights.delete === 'function';
    }

    function ensureHighlightStyles(doc) {
        if (doc.getElementById(HIGHLIGHT_STYLE_ID)) return;
        const style = doc.createElement('style');
        style.id = HIGHLIGHT_STYLE_ID;
        style.textContent =
            `::highlight(${HIGHLIGHT_NAME}) {` +
            ' background-color: rgba(255, 214, 10, 0.45);' +
            ' color: inherit;' +
            '}' +
            `#${HIGHLIGHT_LAYER_ID} {` +
            ' position: absolute; left: 0; top: 0; right: 0;' +
            ' pointer-events: none; z-index: 2147483646;' +
            '}' +
            `#${HIGHLIGHT_LAYER_ID} > span {` +
            ' position: absolute;' +
            ' background-color: rgba(255, 214, 10, 0.45);' +
            ' border-radius: 2px;' +
            '}';
        (doc.head || doc.documentElement).appendChild(style);
    }

    function clearSpokenHighlight(doc, globals = globalThis) {
        if (!doc) return;
        try {
            if (globals?.CSS?.highlights?.delete) {
                globals.CSS.highlights.delete(HIGHLIGHT_NAME);
            }
        } catch {
            /* ignore */
        }
        const layer = doc.getElementById(HIGHLIGHT_LAYER_ID);
        if (layer) layer.remove();
    }

    function paintRectOverlay(doc, range) {
        const rects = typeof range.getClientRects === 'function'
            ? Array.from(range.getClientRects())
            : [];
        const usable = rects.filter((r) => r && r.width > 0 && r.height > 0);
        if (!usable.length) return { mode: 'none' };

        ensureHighlightStyles(doc);
        let layer = doc.getElementById(HIGHLIGHT_LAYER_ID);
        if (!layer) {
            layer = doc.createElement('div');
            layer.id = HIGHLIGHT_LAYER_ID;
            layer.setAttribute('aria-hidden', 'true');
            (doc.body || doc.documentElement).appendChild(layer);
        } else {
            layer.textContent = '';
        }

        const scrollX = doc.defaultView?.scrollX || 0;
        const scrollY = doc.defaultView?.scrollY || 0;
        for (const rect of usable) {
            const span = doc.createElement('span');
            span.style.top = (rect.top + scrollY) + 'px';
            span.style.left = (rect.left + scrollX) + 'px';
            span.style.width = rect.width + 'px';
            span.style.height = rect.height + 'px';
            layer.appendChild(span);
        }
        return { mode: 'rect-overlay' };
    }

    function applySpokenHighlight(doc, range, globals = globalThis) {
        clearSpokenHighlight(doc, globals);
        if (!doc || !range) return { mode: 'none' };

        if (cssHighlightApiAvailable(globals)) {
            try {
                ensureHighlightStyles(doc);
                const highlight = new globals.Highlight(range);
                globals.CSS.highlights.set(HIGHLIGHT_NAME, highlight);
                return { mode: 'css-highlight' };
            } catch {
                // Fall through to rect overlay.
            }
        }
        return paintRectOverlay(doc, range);
    }

    const api = {
        HIGHLIGHT_NAME,
        HIGHLIGHT_LAYER_ID,
        HIGHLIGHT_STYLE_ID,
        normalizePageText,
        findUniqueTextEntry,
        findSentenceRangeInElement,
        cssHighlightApiAvailable,
        applySpokenHighlight,
        clearSpokenHighlight,
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    root.KokoroPageSpokenHighlight = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
