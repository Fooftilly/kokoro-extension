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
    const OWNER_ATTR = 'data-kokoro-spoken-highlight';

    /** Extension-owned DOM / registry identities for the active document. */
    let ownedLayer = null;
    let ownedStyle = null;
    let ownedCssHighlight = null;
    let ownedHighlightName = '';
    let ownedWordHighlight = null;
    let activeRange = null;
    let activeDoc = null;
    let activeGlobals = null;
    let activeMode = 'none';
    let layoutListenersBound = false;
    let layoutRaf = 0;
    let layoutResizeObserver = null;
    let highlightNameCounter = 0;

    function normalizePageText(value) {
        return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    }

    /**
     * Unique-match policy shared with auto-scroll by default: prefer a unique
     * blockText hit, otherwise an exact/substring hit on sourceText. Never
     * guess among duplicates or tiny ambiguous needles.
     *
     * For origin-page highlighting (`requireBlockContext: true`), when the
     * caller supplied block context that no longer uniquely identifies a
     * location, refuse the sentence-only fallback so a repeated sentence in a
     * different paragraph is not painted (#199).
     *
     * With `options.isVisible`, a single visible hit counts as unique: pages can
     * have hidden copies, such as one for small screens (#399).
     */
    function findUniqueTextEntry(entries, sourceText, blockText, options = {}) {
        const source = normalizePageText(sourceText);
        const block = normalizePageText(blockText);
        if (!source || !Array.isArray(entries)) return null;
        const matches = (needle, exact = false) => {
            const hits = entries.filter(({ text }) => (exact ? text === needle : text.includes(needle)));
            const visible = hits.length > 1 && options.isVisible ? hits.filter(options.isVisible) : [];
            return visible.length === 1 ? visible : hits;
        };
        const requireBlock = options.requireBlockContext === true;
        if (block) {
            const blockHits = matches(block);
            if (blockHits.length === 1) return blockHits[0];
            if (requireBlock) return null;
        }
        const sentenceHits = matches(source, source.length < 20);
        return sentenceHits.length === 1 ? sentenceHits[0] : null;
    }

    const FOOTNOTE_LABEL = /^\[?\(?\d+\)?\]?$/;

    /** A link can leave out the query of the page, but not have another one. */
    function isSamePage(target, page) {
        const pathOf = ({ host, pathname }) => host + pathname.replace(/\/$/, '');
        return pathOf(target) === pathOf(page) && (!target.search || target.search === page.search);
    }

    /** Fragment id of a numeric footnote link such as "1" or "[1]" to the same page. */
    function footnoteTargetId(link, pageUrl = link.ownerDocument.location?.href) {
        if (!FOOTNOTE_LABEL.test(link.textContent.trim())) return '';
        const href = link.getAttribute('href') || '';
        const hashIndex = href.indexOf('#');
        if (hashIndex === -1) return '';
        try {
            if (hashIndex > 0 && !isSamePage(new URL(href, pageUrl), new URL(pageUrl))) return '';
        } catch { return ''; }
        return href.slice(hashIndex + 1);
    }

    /** Stands for a <br> among the text nodes of a block. */
    const LINE_BREAK = Object.freeze({ nodeValue: ' ' });

    /** Lists inside an <li> hold items that are read as blocks of their own. */
    function isNestedItemList(node) {
        return (node.tagName === 'UL' || node.tagName === 'OL') &&
            !!node.parentElement?.closest('li') && !!node.querySelector('li');
    }

    const NEVER_READ = 'style, script, noscript, template, select, textarea';
    const NOT_IN_ARTICLE = `${NEVER_READ}, button, [hidden]`;

    /**
     * What an article is spoken without (#399): the footnote references in
     * `footnoteIds`, and what Readability removes. It does not see stylesheets,
     * so text that only these hide is spoken.
     */
    function leftOutOfArticle(footnoteIds = null) {
        return node => {
            if (node.nodeType !== 1) return false;
            if (node.matches(NOT_IN_ARTICLE)) return true;
            if (node.style?.display === 'none' || node.style?.visibility === 'hidden') return true;
            if (node.getAttribute('aria-hidden') === 'true' &&
                !node.getAttribute('class')?.includes('fallback-image')) return true;
            return !!footnoteIds?.size && node.tagName === 'A' && footnoteIds.has(footnoteTargetId(node));
        };
    }

    function hasBox(element, style) {
        if (style.display === 'contents') return true; // its text is shown
        return typeof element.checkVisibility === 'function'
            ? element.checkVisibility() : style.display !== 'none';
    }

    /** What a selection is spoken without: all that the browser does not show or let one select. */
    function leftOutOfSelection(node) {
        const element = node.nodeType === 1 ? node : node.parentElement;
        const style = element?.ownerDocument.defaultView?.getComputedStyle(element);
        if (!style) return false;
        // A hidden element can have visible ones in it, so its text is looked at.
        if (node.nodeType !== 1) return style.visibility !== 'visible' || element.matches('details:not([open])');
        return element.matches(NEVER_READ) || style.userSelect === 'none' || !hasBox(element, style);
    }

    /** Whether the reader of the page can see `element`. */
    function isShown(element) {
        const view = element.ownerDocument.defaultView;
        // A hidden element can have visible ones in it.
        const isVisible = node => view.getComputedStyle(node).visibility === 'visible';
        if (!isVisible(element) && ![...element.querySelectorAll('*')].some(isVisible)) return false;
        if (typeof element.checkVisibility === 'function') {
            // With display: contents, an element has no box, but its text is shown in that of its parent.
            let boxed = element;
            while (boxed.parentElement && view.getComputedStyle(boxed).display === 'contents') boxed = boxed.parentElement;
            return boxed.checkVisibility();
        }
        for (let node = element; node; node = node.parentElement) {
            if (view.getComputedStyle(node).display === 'none') return false;
        }
        return true;
    }

    /**
     * Text nodes that are spoken for `root` itself. Leaves out nested list items
     * and what `isLeftOut` names, see above. A null entry marks a removed list,
     * which separates the text on either side of it. A line break separates
     * words too.
     */
    function collectTextNodes(root, isLeftOut = () => false) {
        const nodes = [];
        const visit = (parent) => {
            for (const node of parent.childNodes) {
                if ((node.nodeType !== 1 && node.nodeType !== 3) || isLeftOut(node)) continue;
                if (node.nodeType === 3) nodes.push(node);
                else if (isNestedItemList(node)) nodes.push(null);
                else if (node.tagName === 'BR') nodes.push(LINE_BREAK);
                else visit(node);
            }
        };
        if (root) visit(root);
        return nodes;
    }

    /** Whitespace-normalized page text of `element` without what `isLeftOut` names. */
    function readablePageText(element, isLeftOut) {
        if (!element) return '';
        const text = element.firstElementChild
            ? collectTextNodes(element, isLeftOut)
                .map(node => (node ? node.nodeValue : ' ')).join('')
            : element.textContent;
        return normalizePageText(text);
    }

    /**
     * Text that stands directly in `element` before, between or after its blocks,
     * as the article reader has it: one entry for each run (#372). With `isInlineSearched`,
     * also text in an element that is no block but has one in it: `<a>News <h3>Title</h3></a>`.
     */
    function looseTexts(element, blockSelector, isLeftOut = () => false, isInlineSearched = false) {
        const texts = [];
        let run = [];
        const finishRun = () => {
            const text = normalizePageText(collectTextNodes({ childNodes: run }, isLeftOut)
                .map(node => (node ? node.nodeValue : ' ')).join(''));
            if (/[\p{L}\p{N}]/u.test(text)) texts.push(text);
            run = [];
        };
        const addNode = (node) => {
            if (node.nodeType === 1 && isLeftOut(node)) return;
            if (node.nodeType !== 1 || !(node.matches(blockSelector) || node.querySelector(blockSelector))) {
                run.push(node);
            } else if (isInlineSearched && !node.matches(blockSelector)) {
                node.childNodes.forEach(addNode);
            } else {
                finishRun();
            }
        };
        element.childNodes.forEach(addNode);
        finishRun();
        return texts;
    }

    /**
     * Whitespace-normalized text of `textNodes` with the DOM position of every
     * character, and the offsets where a nested list was left out.
     */
    function mapNormalizedText(textNodes) {
        let normalized = '';
        const map = [];
        const removedLists = [];
        let afterSpace = true; // drops leading whitespace
        for (const node of textNodes) {
            if (!node) removedLists.push(normalized.length);
            const value = node ? node.nodeValue : ' ';
            for (let i = 0; i < value.length; i++) {
                const isSpace = /\s/.test(value[i]);
                if (isSpace && afterSpace) continue;
                afterSpace = isSpace;
                normalized += isSpace ? ' ' : value[i];
                map.push({ node, offset: i });
            }
        }
        return { normalized: normalized.trimEnd(), map, removedLists };
    }

    /**
     * Finds `needle` inside `element` using whitespace-normalized search while
     * preserving original DOM spelling/offsets. Refuses ambiguous duplicates
     * inside the element. Pass the same `isLeftOut` that was used for the
     * element's index text. Returns null, or a function that gives the Range of
     * the sentence, or of the characters `from` to `to` of its normalized text.
     */
    function findSentenceInElement(element, needle, isLeftOut) {
        const target = normalizePageText(needle);
        if (!element || !target) return null;

        const { normalized, map, removedLists } =
            mapNormalizedText(collectTextNodes(element, isLeftOut));

        const first = normalized.indexOf(target);
        if (first < 0) return null;
        const second = normalized.indexOf(target, first + 1);
        if (second >= 0) return null;
        // A range across a nested list would paint items that are not spoken.
        if (removedLists.some(at => at > first && at < first + target.length)) return null;

        return (from = 0, to = target.length) => {
            const start = map[first + from];
            const end = map[first + to - 1];
            // A line break is no text node, and a sentence neither starts nor ends with it.
            if (!start?.node?.nodeType || !end?.node?.nodeType) return null;
            const range = element.ownerDocument.createRange();
            range.setStart(start.node, start.offset);
            range.setEnd(end.node, end.offset + 1);
            return range;
        };
    }

    function findSentenceRangeInElement(element, needle, isLeftOut) {
        return findSentenceInElement(element, needle, isLeftOut)?.() || null;
    }

    function cssHighlightApiAvailable(globalObj = globalThis) {
        return typeof globalObj?.Highlight === 'function' &&
            !!globalObj.CSS?.highlights &&
            typeof globalObj.CSS.highlights.set === 'function' &&
            typeof globalObj.CSS.highlights.get === 'function' &&
            typeof globalObj.CSS.highlights.delete === 'function';
    }

    /** The spoken word has a highlight of its own on top of that of the sentence (#415). */
    function wordHighlightName(highlightName) {
        return highlightName + '-word';
    }

    function buildOwnedStyleText(highlightName) {
        return highlightName
            ? `::highlight(${highlightName}) {` +
                ' background-color: rgba(255, 214, 10, 0.45);' +
                ' color: inherit;' +
                '}' +
                `::highlight(${wordHighlightName(highlightName)}) {` +
                ' background-color: #ffb300;' +
                ' color: #000;' +
                '}'
            : '';
    }

    function ensureOwnedStyle(doc, highlightName = '') {
        if (ownedStyle && ownedStyle.isConnected) {
            ownedStyle.textContent = buildOwnedStyleText(highlightName);
            return ownedStyle;
        }
        const existing = doc.getElementById(HIGHLIGHT_STYLE_ID);
        // Never adopt a pre-existing page node as ours, even if it carries our
        // marker attribute.
        if (existing) {
            ownedStyle = null;
            return null;
        }
        const style = doc.createElement('style');
        style.id = HIGHLIGHT_STYLE_ID;
        style.setAttribute(OWNER_ATTR, '1');
        style.textContent = buildOwnedStyleText(highlightName);
        (doc.head || doc.documentElement).appendChild(style);
        ownedStyle = style;
        return ownedStyle;
    }

    function nextOwnedHighlightName(globals = globalThis) {
        const registry = globals?.CSS?.highlights;
        do {
            highlightNameCounter += 1;
            const candidate = `${HIGHLIGHT_NAME}-${highlightNameCounter}`;
            if (registry?.get?.(candidate) == null &&
                registry?.get?.(wordHighlightName(candidate)) == null) return candidate;
        } while (true);
    }

    function unbindLayoutListeners() {
        if (layoutResizeObserver) {
            try { layoutResizeObserver.disconnect(); } catch { /* ignore */ }
            layoutResizeObserver = null;
        }
        if (!layoutListenersBound || !activeDoc?.defaultView) {
            layoutListenersBound = false;
            return;
        }
        const view = activeDoc.defaultView;
        view.removeEventListener('scroll', scheduleRectRepaint, true);
        view.removeEventListener('resize', scheduleRectRepaint, true);
        layoutListenersBound = false;
        if (layoutRaf) {
            view.cancelAnimationFrame?.(layoutRaf);
            layoutRaf = 0;
        }
    }

    function bindLayoutListeners(doc) {
        if (layoutListenersBound || !doc?.defaultView) return;
        const view = doc.defaultView;
        // Capture phase catches nested scroll containers.
        view.addEventListener('scroll', scheduleRectRepaint, true);
        view.addEventListener('resize', scheduleRectRepaint, true);
        // Late image/font loads shift layout without scroll/resize/DOM text churn.
        if (typeof view.ResizeObserver === 'function') {
            try {
                layoutResizeObserver = new view.ResizeObserver(() => {
                    scheduleRectRepaint();
                });
                layoutResizeObserver.observe(doc.documentElement);
            } catch {
                layoutResizeObserver = null;
            }
        }
        layoutListenersBound = true;
    }

    function scheduleRectRepaint() {
        if (activeMode !== 'rect-overlay' || !activeDoc?.defaultView) return;
        if (layoutRaf) return;
        const view = activeDoc.defaultView;
        layoutRaf = view.requestAnimationFrame(() => {
            layoutRaf = 0;
            if (activeMode === 'rect-overlay' && activeRange && activeDoc) {
                paintRectOverlay(activeDoc, activeRange, { reuseOwned: true });
            }
        });
    }

    /** Geometry-only refresh for fixed rect overlays after layout-shifting DOM. */
    function refreshSpokenHighlightGeometry() {
        scheduleRectRepaint();
    }

    /**
     * Marks `range` inside the marked sentence, or nothing if it is null. Only with
     * the CSS Highlight API: the player gives no words in a browser without it (#415).
     */
    function applySpokenWord(range, globals = globalThis) {
        const registry = globals?.CSS?.highlights;
        const name = wordHighlightName(ownedHighlightName);
        if (ownedWordHighlight) {
            if (registry?.get?.(name) === ownedWordHighlight) registry.delete(name);
            ownedWordHighlight = null;
        }
        if (!range || activeMode !== 'css-highlight') return;
        ownedWordHighlight = new globals.Highlight(range);
        ownedWordHighlight.priority = 1;
        registry.set(name, ownedWordHighlight);
    }

    function clearSpokenHighlight(doc, globals = globalThis) {
        applySpokenWord(null, globals);
        unbindLayoutListeners();
        activeRange = null;
        activeDoc = null;
        activeGlobals = null;
        activeMode = 'none';

        if (ownedCssHighlight && ownedHighlightName) {
            try {
                const registry = globals?.CSS?.highlights;
                if (typeof registry?.get === 'function' &&
                    registry.get(ownedHighlightName) === ownedCssHighlight) {
                    registry.delete?.(ownedHighlightName);
                }
            } catch {
                /* ignore */
            }
            ownedCssHighlight = null;
            ownedHighlightName = '';
        }

        if (ownedLayer) {
            if (ownedLayer.isConnected) ownedLayer.remove();
            ownedLayer = null;
        }
        if (ownedStyle) {
            if (ownedStyle.isConnected) ownedStyle.remove();
            ownedStyle = null;
        }
        void doc;
    }

    function intersectClientRects(a, b) {
        if (!a || !b) return null;
        const top = Math.max(a.top, b.top);
        const left = Math.max(a.left, b.left);
        const bottom = Math.min(a.bottom, b.bottom);
        const right = Math.min(a.right, b.right);
        if (!(bottom > top) || !(right > left)) return null;
        return {
            top, left, bottom, right,
            width: right - left,
            height: bottom - top,
        };
    }

    function overflowClipsAxis(value) {
        return /^(auto|scroll|hidden|clip)$/.test(String(value || ''));
    }

    /**
     * Intersect `clip` with an ancestor's overflow box, axis by axis.
     * overflow-x:clip + overflow-y:visible must not suppress vertical paint.
     * Returns null when the result has no area.
     */
    function intersectClipWithOverflowBox(clip, box, style) {
        // Fall back to the shorthand when an axis value is unset (some
        // environments only expose `overflow`).
        const clipX = overflowClipsAxis(style.overflowX || style.overflow);
        const clipY = overflowClipsAxis(style.overflowY || style.overflow);
        if (!clipX && !clipY) return clip;
        const next = {
            top: clipY ? Math.max(clip.top, box.top) : clip.top,
            left: clipX ? Math.max(clip.left, box.left) : clip.left,
            bottom: clipY ? Math.min(clip.bottom, box.bottom) : clip.bottom,
            right: clipX ? Math.min(clip.right, box.right) : clip.right,
        };
        next.width = next.right - next.left;
        next.height = next.bottom - next.top;
        if (!(next.bottom > next.top) || !(next.right > next.left)) return null;
        return next;
    }

    /**
     * Visible client area for painting: viewport ∩ overflow-clipping ancestors.
     * Returns null when the range is fully clipped out.
     */
    function visibleClipForRange(doc, range) {
        const view = doc?.defaultView;
        if (!view) return null;
        let clip = {
            top: 0,
            left: 0,
            right: view.innerWidth || 0,
            bottom: view.innerHeight || 0,
            width: view.innerWidth || 0,
            height: view.innerHeight || 0,
        };
        let node = range.commonAncestorContainer;
        if (node && node.nodeType !== Node.ELEMENT_NODE) {
            node = node.parentElement;
        }
        while (node && node !== doc.documentElement) {
            if (node.nodeType === Node.ELEMENT_NODE) {
                const style = view.getComputedStyle?.(node);
                if (style) {
                    const next = intersectClipWithOverflowBox(
                        clip, node.getBoundingClientRect(), style);
                    if (!next) return null;
                    clip = next;
                }
            }
            node = node.parentElement;
        }
        return clip;
    }

    function clipClientRectsToVisible(doc, range, rects) {
        const clip = visibleClipForRange(doc, range);
        if (!clip) return [];
        return (rects || [])
            .map((rect) => intersectClientRects(rect, clip))
            .filter((rect) => rect && rect.width > 0 && rect.height > 0);
    }

    function paintRectOverlay(doc, range, options = {}) {
        const rects = typeof range.getClientRects === 'function'
            ? Array.from(range.getClientRects())
            : [];
        const usable = clipClientRectsToVisible(
            doc, range, rects.filter((r) => r && r.width > 0 && r.height > 0));

        // Keep a valid range + layout listeners even while fully clipped so a
        // later scroll/resize can reveal the highlight without another paint
        // message from the overlay (#199).
        if (!usable.length) {
            activeRange = range;
            activeDoc = doc;
            activeMode = 'rect-overlay';
            bindLayoutListeners(doc);
            if (ownedLayer) ownedLayer.textContent = '';
            return { mode: 'rect-overlay' };
        }

        let layer = ownedLayer;
        if (!layer || !layer.isConnected) {
            const existing = doc.getElementById(HIGHLIGHT_LAYER_ID);
            if (existing) {
                // Collision with page markup — do not hijack or remove it even
                // when it carries our ownership marker.
                if (!options.reuseOwned) {
                    clearSpokenHighlight(doc, activeGlobals || globalThis);
                }
                return { mode: 'none' };
            }
            layer = doc.createElement('div');
            layer.id = HIGHLIGHT_LAYER_ID;
            layer.setAttribute(OWNER_ATTR, '1');
            layer.setAttribute('aria-hidden', 'true');
            layer.style.position = 'fixed';
            layer.style.left = '0';
            layer.style.top = '0';
            layer.style.right = '0';
            layer.style.bottom = '0';
            layer.style.pointerEvents = 'none';
            layer.style.zIndex = '2147483646';
            (doc.body || doc.documentElement).appendChild(layer);
            ownedLayer = layer;
        }
        layer.textContent = '';

        // Fixed + visible client rects: nested scroll / resize handled via listeners.
        for (const rect of usable) {
            const span = doc.createElement('span');
            span.style.position = 'fixed';
            span.style.top = rect.top + 'px';
            span.style.left = rect.left + 'px';
            span.style.width = rect.width + 'px';
            span.style.height = rect.height + 'px';
            span.style.backgroundColor = 'rgba(255, 214, 10, 0.45)';
            span.style.borderRadius = '2px';
            layer.appendChild(span);
        }
        activeRange = range;
        activeDoc = doc;
        activeMode = 'rect-overlay';
        bindLayoutListeners(doc);
        return { mode: 'rect-overlay' };
    }

    function applySpokenHighlight(doc, range, globals = globalThis) {
        clearSpokenHighlight(doc, globals);
        if (!doc || !range) return { mode: 'none' };
        activeGlobals = globals;

        if (cssHighlightApiAvailable(globals)) {
            try {
                const highlightName = nextOwnedHighlightName(globals);
                const style = ensureOwnedStyle(doc, highlightName);
                if (!style) return { mode: 'none' };
                const highlight = new globals.Highlight(range);
                globals.CSS.highlights.set(highlightName, highlight);
                ownedCssHighlight = highlight;
                ownedHighlightName = highlightName;
                activeRange = range;
                activeDoc = doc;
                activeMode = 'css-highlight';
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
        OWNER_ATTR,
        normalizePageText,
        footnoteTargetId,
        isNestedItemList,
        leftOutOfArticle,
        leftOutOfSelection,
        isShown,
        readablePageText,
        looseTexts,
        findUniqueTextEntry,
        findSentenceInElement,
        findSentenceRangeInElement,
        cssHighlightApiAvailable,
        intersectClientRects,
        visibleClipForRange,
        clipClientRectsToVisible,
        applySpokenHighlight,
        applySpokenWord,
        clearSpokenHighlight,
        refreshSpokenHighlightGeometry,
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    root.KokoroPageSpokenHighlight = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
