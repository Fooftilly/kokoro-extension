// `var`, because this file can be injected into a page more than once.
var LIST_REST_ATTR = 'data-kokoro-list-rest';

/** Shown in the player as blocks of their own, but not read. */
var SHOWN_BLOCKS = 'pre, table, figure';
var LIST_ITEM_PARTS = 'p, h1, h2, h3, h4, h5, h6, address, article, aside, blockquote, center, dd, details, div, dl, dt, ' +
    `footer, header, hr, main, ol, section, summary, ul, ${SHOWN_BLOCKS}`;

var hasImage = node => node.nodeType === 1 && (node.matches('img') || !!node.querySelector('img'));

/**
 * The parts of a list item in order, each as sibling nodes: a block element, or
 * the text and inline elements between two of them. Null stands for something
 * that is a block of its own: a nested list, code, a table or a figure.
 */
function listItemParts(container) {
    const parts = [];
    let run = null;
    for (const node of container.childNodes) {
        const isElement = node.nodeType === 1;
        if (isElement && (node.matches(SHOWN_BLOCKS) || (node.matches('ul, ol') && node.querySelector('li')))) {
            parts.push(null);
        } else if (isElement && node.querySelector(LIST_ITEM_PARTS)) {
            parts.push(...listItemParts(node));
        } else if (isElement && node.matches(LIST_ITEM_PARTS)) {
            parts.push([node]);
        } else if (run) {
            run.push(node);
            continue;
        } else {
            parts.push(run = [node]);
            continue;
        }
        run = null;
    }
    return parts;
}

/**
 * Wrap each further part of a list item, so that it is read on its own and in
 * order. The first text stays in the item itself (#343, #404).
 */
function separateListItemParts(articleDoc) {
    articleDoc.querySelectorAll('li').forEach(item => {
        if (item.closest(SHOWN_BLOCKS)) return;
        let isFirst = true;
        let holder = item; // of the last text, for an image after it
        for (const part of listItemParts(item)) {
            if (!part) {
                holder = null;
                isFirst = false;
            } else if (!part.some(node => node.textContent.trim()) && (holder || !part.some(hasImage))) {
                if (holder && holder !== item) holder.append(...part);
            } else if (isFirst) {
                isFirst = false;
            } else {
                holder = articleDoc.createElement('div');
                holder.setAttribute(LIST_REST_ATTR, '');
                part[0].before(holder);
                holder.append(...part);
            }
        }
    });
}

/** Number of each item of the numbered lists, as a browser shows it. */
function listNumbers(articleDoc) {
    const numbers = new Map();
    articleDoc.querySelectorAll('ol').forEach(list => {
        const items = [...list.children].filter(child => child.tagName === 'LI');
        const step = list.reversed ? -1 : 1;
        let number = list.hasAttribute('start') || !list.reversed ? list.start : items.length;
        items.forEach(item => {
            if (item.hasAttribute('value')) number = item.value;
            numbers.set(item, number);
            number += step;
        });
    });
    return numbers;
}

/**
 * Whether the target of a numeric link is a note, which can leave the text. A
 * number can also link to a section, a figure or an equation (#347).
 */
function isFootnote(note, link) {
    // The title of a reference in a list can have a formula.
    const other = 'h1, h2, h3, h4, h5, h6, section, article, figure, table' + (note.tagName === 'LI' ? '' : ', math');
    return Boolean(link.compareDocumentPosition(note) & 4) && // the note follows the link
        !note.contains(link) && !note.closest('h1, h2, h3, h4, h5, h6, figure, table, math') &&
        !note.matches(other) && !note.querySelector(other) &&
        (/^(?:LI|P|ASIDE)$/.test(note.tagName) ||
            (note.textContent.length <= 1000 && !note.querySelector('img')));
}

var LOOSE_TEXT_ATTR = 'data-kokoro-loose-text';

/**
 * Wrap text that stands directly in a container such as dt, details or blockquote,
 * with the inline elements beside it, so that it is a block of its own (#372).
 * `blockSelector`: elements that become blocks with all their text.
 */
function wrapLooseText(container, blockSelector) {
    const separate = `${blockSelector}, address, article, aside, blockquote, center, dd, details, div, dl, dt, footer, ` +
        'form, header, hr, main, nav, ol, section, summary, ul';
    const noText = 'audio, button, canvas, iframe, nav, noscript, object, script, select, style, svg, template, textarea, video';
    let run = [];
    const wrapRun = () => {
        if (/[\p{L}\p{N}]/u.test(run.map(node => node.textContent).join(''))) {
            const wrapper = container.ownerDocument.createElement('div');
            wrapper.setAttribute(LOOSE_TEXT_ATTR, '');
            run[0].before(wrapper);
            wrapper.append(...run);
        }
        run = [];
    };
    for (const node of [...container.childNodes]) {
        const isElement = node.nodeType === 1;
        if (node.nodeType === 3 || (isElement && !node.matches(`${separate}, ${noText}`) && !node.querySelector(separate))) {
            run.push(node);
            continue;
        }
        if (!isElement) continue; // a comment
        wrapRun();
        if (!node.matches(`${blockSelector}, ${noText}`)) wrapLooseText(node, blockSelector);
    }
    wrapRun();
}

/** How deep a list item is, 0 at the top, and the kind of list that it is in. */
function listPlace(node) {
    const lists = [];
    for (let list = node.closest('ul, ol'); list; list = list.parentElement?.closest('ul, ol')) {
        lists.push(list);
    }
    return {
        depth: Math.min(Math.max(0, lists.length - 1), 10),
        listType: lists[0]?.tagName.toLowerCase() || 'ul',
    };
}

/** Block for a list item without the parts of it that are blocks of their own. */
function listItemBlock(node, getSanitizedHtml) {
    const ownItem = node.cloneNode(true);
    ownItem.querySelectorAll(`ul, ol, ${SHOWN_BLOCKS}, [${LIST_REST_ATTR}]`).forEach(nested => {
        if (!/^[OU]L$/.test(nested.tagName) || nested.querySelector('li')) nested.replaceWith(' ');
    });
    const text = ownItem.textContent.replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return {
        type: 'list-item',
        content: text,
        html: getSanitizedHtml(ownItem),
        ...listPlace(node),
        isQuote: !!node.closest('blockquote'),
    };
}

var BLOCK_ELEMENTS = 'address, article, aside, blockquote, caption, center, dd, details, dialog, div, dl, dt, ' +
    'fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, hr, legend, li, main, menu, nav, ' +
    'ol, p, pre, search, section, summary, svg text, table, td, th, tr, ul';

/** Whether the text of `element` stands apart from the text around it. */
function isTextBlock(element) {
    if (element.matches(BLOCK_ELEMENTS)) return true;
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    return /^(?:block|flex|flow-root|grid|list-item|table(?:-(?:caption|cell|row))?)$/.test(style.display) &&
        // A drop cap, a note only for screen readers and a formula are in the middle of a sentence.
        (style.cssFloat || 'none') === 'none' && !/^(?:absolute|fixed)$/.test(style.position) &&
        !element.closest('math') && !element.querySelector('math') && /\S/.test(element.textContent);
}

/** Speech block for selected text; `parent` is the element that it starts in. */
function selectedBlock(content, parent) {
    const html = parent.ownerDocument.createElement('div');
    html.textContent = content;
    const part = parent.closest('h1, h2, h3, h4, h5, h6, li');
    const isItem = part?.tagName === 'LI';
    return {
        type: isItem ? 'list-item' : part?.tagName.toLowerCase() || 'text',
        content,
        html: html.innerHTML,
        ...(isItem ? listPlace(part) : {}),
        isQuote: !!parent.closest('blockquote'),
        isSelected: true,
    };
}

/**
 * One speech block for each paragraph, heading, list item or other block element
 * that the selection touches, with the selected part of its text (#398). None if
 * the selection is not in the text of the page, but in a text field, for example.
 */
function selectionBlocks(selection) {
    const { leftOutOfSelection, normalizePageText } = globalThis.KokoroPageSpokenHighlight;
    const blocks = [];
    let text = '';
    let parent = null; // of the first characters in `text`
    const finishBlock = () => {
        if (parent) blocks.push(selectedBlock(normalizePageText(text), parent));
        text = '';
        parent = null;
    };
    const visit = (node, range) => {
        if ((node.nodeType !== 1 && node.nodeType !== 3) || !range.intersectsNode(node) || leftOutOfSelection(node)) return;
        if (node.nodeType === 3) {
            const end = node === range.endContainer ? range.endOffset : node.length;
            const selected = node.data.slice(node === range.startContainer ? range.startOffset : 0, end);
            if (/\S/.test(selected)) parent ||= node.parentElement;
            text += selected;
            return;
        }
        if (node.tagName === 'BR') text += ' ';
        const isBlock = isTextBlock(node);
        if (isBlock) finishBlock();
        node.childNodes.forEach(child => visit(child, range));
        if (isBlock) finishBlock();
    };
    for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        visit(range.commonAncestorContainer, range);
        finishBlock();
    }
    return blocks;
}

// Extract logic for testing
function parseArticle(doc, win = window) {
    return new Promise((resolve) => {
        try {
            const documentClone = doc.cloneNode(true);
            const classesToPreserve = [
                'caption', 'wp-caption-text', 'image-caption', 'figure-caption', 'figcaption-text', 'credit', 'legacy-caption',
                'newsletter', 'promo', 'subscribe', 'subscription', 'cta', 'advertisement'
            ];
            // Readability is assumed to be available globally
            const article = new Readability(documentClone, { classesToPreserve }).parse();
            if (article && article.textContent) {
                // Clean up whitespace a bit
                const docParser = new DOMParser();
                const articleDoc = docParser.parseFromString(article.content, 'text/html');

                // Process footnotes (convert numeric internal links to tooltips)
                try {
                    const footnoteCache = new Map();
                    const footnoteIds = new Set();
                    const allLinks = articleDoc.querySelectorAll('a');
                    const { footnoteTargetId } = globalThis.KokoroPageSpokenHighlight;
                    allLinks.forEach(link => {
                        const text = link.textContent.trim();
                        const id = footnoteTargetId(link, win.location.href);
                        // The links of a removed note are still in this list.
                        if (!id || !link.isConnected) return;
                        let noteText = null;
                        if (footnoteCache.has(id)) {
                            noteText = footnoteCache.get(id);
                        } else {
                            let target = articleDoc.getElementById(id);
                            if (!target && typeof CSS !== 'undefined' && CSS.escape) {
                                try {
                                    target = articleDoc.querySelector(`#${CSS.escape(id)}`) || articleDoc.querySelector(`[name="${CSS.escape(id)}"]`);
                                } catch (e) { }
                            }
                            if (target) {
                                let contentEl = target;
                                if ((target.tagName === 'A' || target.tagName === 'SPAN') && target.closest('li')) {
                                    contentEl = target.closest('li');
                                }
                                noteText = contentEl.textContent.trim();
                                noteText = noteText.replace(/[↩↑^]/g, '').replace(/^\d+\.?\s*/, '').trim();
                                if (!noteText || !isFootnote(contentEl, link)) return;
                                footnoteCache.set(id, noteText);
                                contentEl.remove();
                            }
                        }
                        if (noteText && noteText.length > 0) {
                            const span = articleDoc.createElement('span');
                            span.className = 'footnote-ref';
                            span.textContent = '';
                            span.setAttribute('data-ref', text);
                            span.title = noteText;
                            span.setAttribute('data-content', noteText);
                            link.replaceWith(span);
                            footnoteIds.add(id);
                        }
                    });
                    // The live page still shows these references. Page matching
                    // must leave out the same ones to find the spoken text.
                    globalThis.kokoroFootnoteIds = footnoteIds;
                } catch (e) {
                    console.warn("Footnote processing error", e);
                }

                // Extract paragraphs, headers, and images
                const blocks = [];
                const captionSelector = 'figcaption, .caption, .wp-caption-text, .image-caption, .figure-caption, .figcaption-text, .credit, .legacy-caption';
                const promoSelector = '.newsletter, .promo, .subscribe, .subscription, .cta, .advertisement';
                const promoRegex = /(?:subscribe|sign up|join).{0,60}(?:newsletter|mailing list|community|updates?)|(?:support|donate).{0,60}(?:us|our work|patreon)|(?:follow|connect with).{0,60}(?:us|on social)/i;
                separateListItemParts(articleDoc);
                const blockSelector = `p, h1, h2, h3, h4, h5, h6, li, [${LIST_REST_ATTR}], img, table, figure, pre, ${captionSelector}, ${promoSelector}`;
                wrapLooseText(articleDoc.body, blockSelector);
                const numbers = listNumbers(articleDoc);
                const startedItems = new Set();
                const itemsWithoutText = new Set();
                const nodes = articleDoc.body.querySelectorAll(`${blockSelector}, [${LOOSE_TEXT_ATTR}]`);

                function getSanitizedHtml(node) {
                    const clone = node.cloneNode(true);
                    // Clean up links in the clone
                    const links = clone.querySelectorAll('a');
                    links.forEach(a => {
                        try {
                            const href = a.getAttribute('href');
                            if (href) {
                                a.href = new URL(href, win.location.href).href;
                                a.target = '_blank';
                                a.rel = 'noopener noreferrer';
                            }
                        } catch (e) { }
                    });
                    return clone.innerHTML.trim();
                }

                nodes.forEach(node => {
                    // Avoid duplicating content inside tables or figures if we are processing the container
                    const closestTable = node.closest('table');
                    if (closestTable && closestTable !== node) return;

                    const closestFigure = node.closest('figure');
                    if (closestFigure && closestFigure !== node) return;

                    const closestCaption = node.closest(captionSelector);
                    if (closestCaption && closestCaption !== node) return;

                    const closestLI = node.closest('li');
                    if (closestLI && closestLI !== node && !node.matches(`${SHOWN_BLOCKS}, [${LIST_REST_ATTR}]`) &&
                        !(node.tagName === 'IMG' && itemsWithoutText.has(node.closest(`li, [${LIST_REST_ATTR}]`)))) return;

                    if (node.tagName === 'IMG') {
                        let src = null;

                        // 1. Try srcset for potentially higher resolution
                        const srcset = node.getAttribute('srcset');
                        if (srcset) {
                            // Each candidate is an address (everything up to the next white space, so it may
                            // contain commas) followed by optional descriptors up to the next comma.
                            // Take the last one which is usually the highest resolution.
                            let lastUrl = null;
                            for (const m of srcset.matchAll(/\s*(\S*[^,\s])(?:\s+([^,]+))?\s*(?:,|$)/g)) {
                                lastUrl = m[1];
                            }
                            if (lastUrl) src = lastUrl;
                        }

                        // 2. Try Substack-specific data-attrs
                        if (!src) {
                            const dataAttrs = node.getAttribute('data-attrs');
                            if (dataAttrs) {
                                try {
                                    const attrs = JSON.parse(dataAttrs);
                                    if (attrs.src) src = attrs.src;
                                } catch (e) { }
                            }
                        }

                        // 3. Try data-src / data-actual-src
                        if (!src || src.startsWith('data:image')) {
                            src = node.getAttribute('data-src') || node.getAttribute('data-actual-src');
                        }

                        // 4. Fallback to src
                        if (!src || src.startsWith('data:image')) {
                            src = node.getAttribute('src');
                        }

                        if (src) {
                            try {
                                const absSrc = new URL(src, win.location.href).href;
                                blocks.push({ type: 'image', src: absSrc });
                            } catch (e) { }
                        }
                    } else if (node.tagName === 'TABLE') {
                        // We want the whole table tag, so we clone it and fix links.
                        const clone = node.cloneNode(true);
                        const links = clone.querySelectorAll('a');
                        links.forEach(a => {
                            try {
                                const href = a.getAttribute('href');
                                if (href) {
                                    a.href = new URL(href, win.location.href).href;
                                    a.target = '_blank';
                                    a.rel = 'noopener noreferrer';
                                }
                            } catch (e) { }
                        });
                        blocks.push({ type: 'html', content: "Table", html: clone.outerHTML });
                    } else if (node.tagName === 'LI' || node.hasAttribute(LIST_REST_ATTR)) {
                        const block = listItemBlock(node, getSanitizedHtml);
                        if (block) {
                            // Only the first text of an item has its number or bullet.
                            if (startedItems.has(closestLI)) block.isContinued = true;
                            else if (numbers.has(closestLI)) block.number = numbers.get(closestLI);
                            startedItems.add(closestLI);
                            blocks.push(block);
                        } else {
                            itemsWithoutText.add(node);
                        }
                    } else if (node.tagName === 'PRE') {
                        // Extract code blocks
                        const codeNode = node.querySelector('code') || node;
                        const text = codeNode.textContent;
                        if (text.trim().length > 0) {
                            blocks.push({
                                type: 'code',
                                content: text,
                                html: getSanitizedHtml(node)
                            });
                        }
                    } else if (node.tagName === 'FIGURE') {
                        const clone = node.cloneNode(true);
                        const links = clone.querySelectorAll('a');
                        links.forEach(a => {
                            try {
                                const href = a.getAttribute('href');
                                if (href) {
                                    a.href = new URL(href, win.location.href).href;
                                    a.target = '_blank';
                                    a.rel = 'noopener noreferrer';
                                }
                            } catch (e) { }
                        });
                        // Figures often contain images. We can render the whole figure as an HTML block.
                        blocks.push({ type: 'html', content: "Figure", html: clone.outerHTML });
                    } else if (node.matches(captionSelector)) {
                        const text = node.textContent.replace(/\s+/g, ' ').trim();
                        if (text.length > 0) blocks.push({ type: 'caption', content: text });
                    } else {
                        const text = node.textContent.replace(/\s+/g, ' ').trim();
                        if (text.length > 0) {
                            const isPromoClass = node.matches(promoSelector);
                            const isPromoText = text.length < 300 && promoRegex.test(text);
                            if (isPromoClass || isPromoText) {
                                blocks.push({ type: 'silent', content: text });
                            } else {
                                const html = getSanitizedHtml(node);
                                let type = 'text';
                                if (/^H[1-6]$/.test(node.tagName)) {
                                    type = node.tagName.toLowerCase();
                                }
                                blocks.push({
                                    type: type,
                                    content: text,
                                    html: html,
                                    isQuote: !!node.closest('blockquote')
                                });
                            }
                        }
                    }
                });

                const cleanText = blocks.filter(b => /^(?:text|list-item|h[1-6])$/.test(b.type)).map(b => b.content).join('\n\n');
                resolve({ text: cleanText, content: blocks });
            } else {
                resolve({ text: null });
            }
        } catch (e) {
            console.error("Kokoro Readability Error:", e);
            resolve({ text: null });
        }
    });
}

// Keep an MV3 message-response channel alive until parsing completes. Failure must
// still send a response; otherwise the caller waits for a channel that never replies.
function respondToArticleRequest(parse, sendResponse) {
    return Promise.resolve().then(parse).then(result => {
        if (!result || !result.text) {
            sendResponse({ error: 'Could not extract article text.' });
        } else {
            sendResponse(result);
        }
    }).catch(error => {
        console.error('Kokoro: article extraction failed', error);
        sendResponse({ error: 'Could not extract article text.' });
    });
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { parseArticle, respondToArticleRequest, selectionBlocks };
}

if (typeof window !== 'undefined' && !window.kokoroContentInjected) {
    window.kokoroContentInjected = true;

    const posApi = globalThis.KokoroOverlayPosition;
    let overlayDragState = null;

    function getOverlayViewport() {
        return {
            viewportWidth: window.innerWidth || document.documentElement.clientWidth || 0,
            viewportHeight: window.innerHeight || document.documentElement.clientHeight || 0
        };
    }

    function getOverlayPlayerSize(collapsed) {
        return {
            width: posApi.OVERLAY_POPUP_WIDTH,
            height: collapsed ? posApi.OVERLAY_COLLAPSED_HEIGHT : posApi.OVERLAY_POPUP_HEIGHT
        };
    }

    /** Trusted overlay origin from the extension URL — never from mutable iframe.src. */
    function getExtensionOverlayOrigin() {
        try {
            const url = new URL(browser.runtime.getURL('overlay.html'));
            // Browsers expose chrome-/moz-extension origins; Node/jsdom serialize them as "null".
            if (url.origin && url.origin !== 'null') {
                return url.origin;
            }
            if (url.protocol === 'chrome-extension:' || url.protocol === 'moz-extension:') {
                return `${url.protocol}//${url.host}`;
            }
        } catch (e) { }
        return null;
    }

    function postToOverlayIframe(iframe, data) {
        if (!iframe || !iframe.contentWindow) return;
        const targetOrigin = getExtensionOverlayOrigin();
        if (!targetOrigin) return;
        iframe.contentWindow.postMessage(data, targetOrigin);
    }

    /** Accept page-bridge messages only from our overlay iframe at the extension origin. */
    function isTrustedOverlayIframeMessage(event) {
        const container = document.getElementById('kokoro-overlay-container');
        const iframe = container && container.querySelector('iframe');
        if (!iframe || event.source !== iframe.contentWindow) {
            return false;
        }
        const extensionOrigin = getExtensionOverlayOrigin();
        if (!extensionOrigin || !event.origin || event.origin !== extensionOrigin) {
            return false;
        }
        return true;
    }

    function postOverlayState(container) {
        const iframe = container && container.querySelector('iframe');
        if (!iframe) return;
        postToOverlayIframe(iframe, {
            action: 'KOKORO_OVERLAY_STATE',
            mode: container.dataset.mode || 'popup',
            collapsed: container.dataset.collapsed === '1',
            draggable: container.dataset.mode !== 'full'
        });
    }

    function applyFloatingGeometry(container, left, top, collapsed) {
        const size = getOverlayPlayerSize(collapsed);
        const clamped = posApi.clampOverlayPosition(left, top, {
            ...size,
            ...getOverlayViewport()
        });
        container.dataset.mode = 'popup';
        container.dataset.collapsed = collapsed ? '1' : '0';
        container.style.position = 'fixed';
        container.style.top = `${clamped.top}px`;
        container.style.left = `${clamped.left}px`;
        container.style.right = 'auto';
        container.style.bottom = 'auto';
        container.style.width = `${size.width}px`;
        container.style.height = `${size.height}px`;
        container.style.borderRadius = '12px';
        container.style.background = '';
        container.style.display = 'block';
        container.style.justifyContent = '';
        container.style.alignItems = '';
        container.style.backdropFilter = '';
        container.style.boxShadow = '0 4px 12px rgba(0,0,0,0.15)';
        return clamped;
    }

    function persistOverlayPosition(left, top) {
        const serialized = posApi.serializeOverlayPosition({ left, top });
        if (!serialized) return;
        browser.storage.local.set({
            [posApi.getOverlayPositionStorageKey()]: serialized
        });
    }

    function clearFullModeChrome(container, iframe) {
        document.body.style.overflow = '';
        container.style.borderRadius = '12px';
        container.style.background = '';
        container.style.display = 'block';
        container.style.justifyContent = '';
        container.style.alignItems = '';
        container.style.backdropFilter = '';
        if (iframe) {
            iframe.style.width = '100%';
            iframe.style.height = '100%';
            iframe.style.maxWidth = '';
            iframe.style.maxHeight = '';
            iframe.style.borderRadius = '';
            iframe.style.boxShadow = '';
        }
    }

    function switchContainerToFloating(container, { collapsed = false } = {}) {
        const iframe = container.querySelector('iframe');
        clearFullModeChrome(container, iframe);
        const size = getOverlayPlayerSize(collapsed);
        return browser.storage.local.get(posApi.getOverlayPositionStorageKey())
            .catch((e) => {
                console.warn('Kokoro: failed to read overlay position', e);
                return {};
            })
            .then((data) => {
                const restored = posApi.restoreOverlayPosition(
                    data && data[posApi.getOverlayPositionStorageKey()],
                    { ...size, ...getOverlayViewport() }
                );
                applyFloatingGeometry(container, restored.left, restored.top, collapsed);
                postOverlayState(container);
                return restored;
            });
    }

    function endOverlayDrag() {
        if (!overlayDragState) return;
        const { container } = overlayDragState;
        const left = Number.parseFloat(container.style.left);
        const top = Number.parseFloat(container.style.top);
        if (Number.isFinite(left) && Number.isFinite(top)) {
            persistOverlayPosition(left, top);
        }
        overlayDragState = null;
    }

    function onOverlayDragMove(dx, dy) {
        if (!overlayDragState) return;
        const { container } = overlayDragState;
        const collapsed = container.dataset.collapsed === '1';
        const left = Number.parseFloat(container.style.left);
        const top = Number.parseFloat(container.style.top);
        if (!Number.isFinite(left) || !Number.isFinite(top)) return;
        applyFloatingGeometry(
            container,
            left + dx,
            top + dy,
            collapsed
        );
    }

    function startOverlayDrag() {
        const container = document.getElementById('kokoro-overlay-container');
        if (!container || container.dataset.mode === 'full') return;
        // Pointer sequence stays in the overlay iframe (explicit capture). The host
        // only applies forwarded screen-space deltas — no iframe pointer-events toggle
        // and no parent-window move listeners (those miss touch implicit capture).
        overlayDragState = { container };
    }

    function setOverlayCollapsed(collapsed) {
        const container = document.getElementById('kokoro-overlay-container');
        if (!container) return;
        const wantCollapsed = !!collapsed;

        // Collapse from full mode → floating compact (keeps iframe/audio alive).
        if (container.dataset.mode === 'full') {
            switchContainerToFloating(container, { collapsed: wantCollapsed });
            return;
        }

        const left = Number.parseFloat(container.style.left);
        const top = Number.parseFloat(container.style.top);
        const size = getOverlayPlayerSize(wantCollapsed);
        const fallback = posApi.defaultOverlayPosition({
            width: size.width,
            viewportWidth: getOverlayViewport().viewportWidth
        });
        const nextLeft = Number.isFinite(left) ? left : fallback.left;
        const nextTop = Number.isFinite(top) ? top : fallback.top;
        applyFloatingGeometry(container, nextLeft, nextTop, wantCollapsed);
        postOverlayState(container);
    }

    function clampFloatingOverlayToViewport() {
        const container = document.getElementById('kokoro-overlay-container');
        if (!container || container.dataset.mode === 'full') return;
        const collapsed = container.dataset.collapsed === '1';
        const left = Number.parseFloat(container.style.left);
        const top = Number.parseFloat(container.style.top);
        const size = getOverlayPlayerSize(collapsed);
        const fallback = posApi.defaultOverlayPosition({
            width: size.width,
            viewportWidth: getOverlayViewport().viewportWidth
        });
        applyFloatingGeometry(
            container,
            Number.isFinite(left) ? left : fallback.left,
            Number.isFinite(top) ? top : fallback.top,
            collapsed
        );
    }

    function removeOverlayContainer() {
        endOverlayDrag();
        clearPageSpokenHighlight();
        const container = document.getElementById('kokoro-overlay-container');
        if (container) {
            container.remove();
        }
        document.body.style.overflow = '';
    }

    function styleFullModeContainer(container, iframe, isDark) {
        container.style.top = '0';
        container.style.left = '0';
        container.style.width = '100vw';
        container.style.height = '100vh';
        container.style.borderRadius = '0';
        container.style.background = 'rgba(0, 0, 0, 0.7)';
        container.style.display = 'flex';
        container.style.justifyContent = 'center';
        container.style.alignItems = 'center';
        container.style.backdropFilter = 'blur(4px)';
        iframe.style.width = '80%';
        iframe.style.maxWidth = '900px';
        iframe.style.height = '90%';
        iframe.style.maxHeight = '90vh';
        iframe.style.borderRadius = '12px';
        iframe.style.boxShadow = '0 10px 30px rgba(0,0,0,0.3)';
        iframe.style.background = isDark ? '#1e1e1e' : 'white';
    }

    /** The address of a player that gets only what it is opened for. */
    function overlayPlayerUrl({ readingId, sessionId }) {
        const query = sessionId ? `returnedSession=${sessionId}` : `reading=${readingId}`;
        return `${browser.runtime.getURL('overlay.html')}?${query}`;
    }

    let playerRequest = null; // what the next player is created for
    let isPlayerLoaded = false;
    let nextReadingId = null; // came while the player was still loading

    function sendReadingToPlayer(iframe, readingId) {
        postToOverlayIframe(iframe, { action: 'RELOAD_DATA', readingId });
    }

    function mountOverlayPlayer(request, data) {
        if (document.getElementById('kokoro-overlay-container')) {
            window.kokoroIsCreatingPlayer = false;
            return;
        }

        const isDark = data.theme === 'dark';
        const isFull = request.mode === 'full';
        const positionKey = posApi.getOverlayPositionStorageKey();
        const container = document.createElement('div');
        container.id = 'kokoro-overlay-container';
        container.dataset.mode = isFull ? 'full' : 'popup';
        container.dataset.collapsed = '0';
        container.style.position = 'fixed';
        container.style.zIndex = '2147483647';
        container.style.boxShadow = '0 4px 12px rgba(0,0,0,0.15)';
        container.style.borderRadius = '12px';
        container.style.overflow = 'hidden';
        container.style.border = 'none';
        container.style.opacity = '0';
        container.style.transition = 'opacity 0.2s ease-in-out';

        const iframe = document.createElement('iframe');
        iframe.src = overlayPlayerUrl(request);
        isPlayerLoaded = false;
        nextReadingId = null;
        iframe.style.border = 'none';
        iframe.allow = 'autoplay';
        iframe.tabIndex = '-1';
        iframe.style.background = isDark ? '#1e1e1e' : 'white';
        iframe.style.colorScheme = isDark ? 'dark' : 'light';
        iframe.addEventListener('load', () => {
            iframe.focus();
            postOverlayState(container);
            isPlayerLoaded = true;
            if (nextReadingId) sendReadingToPlayer(iframe, nextReadingId);
            nextReadingId = null;
        });

        if (isFull) {
            styleFullModeContainer(container, iframe, isDark);
        } else {
            const size = getOverlayPlayerSize(false);
            const restored = posApi.restoreOverlayPosition(data[positionKey], {
                ...size,
                ...getOverlayViewport()
            });
            applyFloatingGeometry(container, restored.left, restored.top, false);
            iframe.style.width = '100%';
            iframe.style.height = '100%';
        }

        container.appendChild(iframe);
        document.body.appendChild(container);
        window.kokoroIsCreatingPlayer = false;
        if (isFull) {
            document.body.style.overflow = 'hidden';
        }
    }

    function showOverlayPlayer(request) {
        const existingContainer = document.getElementById('kokoro-overlay-container');
        if (existingContainer) {
            // A player that comes back from its window (#207) replaces no other one.
            if (request.sessionId) return;
            if (isPlayerLoaded) {
                sendReadingToPlayer(existingContainer.querySelector('iframe'), request.readingId);
            } else {
                nextReadingId = request.readingId;
            }
            return;
        }
        if (window.kokoroIsCreatingPlayer) {
            if (request.readingId) playerRequest = request; // the last one counts
            return;
        }
        window.kokoroIsCreatingPlayer = true;
        playerRequest = request;
        const positionKey = posApi.getOverlayPositionStorageKey();
        browser.storage.local.get(['theme', positionKey]).then((data) => {
            mountOverlayPlayer(playerRequest, data);
        }).catch((e) => {
            window.kokoroIsCreatingPlayer = false;
            console.error('Error creating overlay', e);
        });
    }

    /** Blocks of the selection on the page, if `text` from the context menu is that selection. */
    function blocksOfSelectedText(text) {
        // In Firefox, a text field has a selection of its own beside that of the page.
        const selection = window.getSelection();
        const [onPage, asked] = [selection.toString(), text].map(value => value.replace(/\s+/g, ''));
        // The menu can have only the beginning of a very long text.
        const isSame = onPage === asked || (asked.length > 5000 && onPage.startsWith(asked));
        return isSame ? selectionBlocks(selection) : [];
    }

    browser.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.action === "PING") {
            sendResponse({ action: "PONG" });
            return;
        }

        if (request.action === "PARSE_ARTICLE") {
            void respondToArticleRequest(() => parseArticle(document), sendResponse);
            return true;
        }

        if (request.action === "GET_PAGE") {
            // The time tells this visit apart from another one at the same address.
            sendResponse({ url: location.href, loadedAt: performance.timeOrigin });
            return;
        }

        if (request.action === "GET_SELECTION") {
            sendResponse({ content: blocksOfSelectedText(request.text) });
            return;
        }

        if (request.action === "SHOW_PLAYER") {
            showOverlayPlayer(request);
        } else if (request.action === "REMOVE_PLAYER") {
            removeOverlayContainer();
        } else if (request.action === "NAV_NEXT" || request.action === "NAV_PREV") {
            const container = document.getElementById('kokoro-overlay-container');
            if (container) {
                postToOverlayIframe(container.querySelector('iframe'), request.action);
            }
        } else if (request.action === "CHECK_PLAYER_ACTIVE") {
            const container = document.getElementById('kokoro-overlay-container');
            // Check if it exists and is not hidden
            if (container && container.style.opacity !== '0') {
                sendResponse({ active: true });
            } else {
                sendResponse({ active: false });
            }
        }
    });

    window.addEventListener('resize', clampFloatingOverlayToViewport);

    // One source-page text snapshot per DOM revision. Reader navigation can
    // emit hundreds of sentences: rescanning entire article ancestors for
    // every sentence is both unnecessary and increasingly expensive.
    const highlightApi = globalThis.KokoroPageSpokenHighlight;
    const basicTextSelector = 'p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote, div, section, article, main';
    const looseTextSelector = 'dt, dd, summary, details, address, center';
    const scrollTextSelector = `${basicTextSelector}, ${looseTextSelector}`;
    /** parseArticle() reads these as one block, whatever elements are in them. */
    const wholeBlockSelector = 'li, table, figure, pre';
    /** Elements with a text of their own: a selection is split at every block element (#427). */
    const textSelectorIn = (element, form) => {
        if (form === 'selection') return BLOCK_ELEMENTS;
        return element.closest(wholeBlockSelector) ? basicTextSelector : scrollTextSelector;
    };
    const isSearched = {
        article: el => el.matches(scrollTextSelector) &&
            !(el.matches(looseTextSelector) && el.closest(wholeBlockSelector)),
        selection: () => true,
    };
    const scrollNormalize = value => highlightApi?.normalizePageText
        ? highlightApi.normalizePageText(value)
        : (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
    let scrollTextIndexes = {}; // for each form of the text that was needed
    let scrollTextFootnoteIds = null; // references the article form was built without
    let scrollTextObserver = null;
    /** Active spoken highlight provenance for mutation revalidation (#199). */
    let activePageHighlight = null;
    let highlightMutationRaf = 0;

    function clearPageSpokenHighlight() {
        activePageHighlight = null;
        if (highlightApi?.clearSpokenHighlight) {
            highlightApi.clearSpokenHighlight(document);
        }
    }

    /**
     * An article and a selection are spoken without different parts of the page,
     * and the player does not know which one it has. So both forms are tried (#399).
     */
    const textForms = {
        article: node => leftOutOfArticle(node),
        selection: node => highlightApi.leftOutOfSelection(node),
    };
    let leftOutOfArticle = highlightApi.leftOutOfArticle();

    /**
     * Unique page element of the spoken text, and what its text was matched without.
     * With `requireBlockContext`, the sentence must not move to a different paragraph
     * when the original block context disappeared or became ambiguous (#199).
     */
    function findOnPage(sourceText, blockText, requireBlockContext) {
        const needle = scrollNormalize(blockText) || scrollNormalize(sourceText);
        const options = { requireBlockContext, isVisible: ({ element }) => highlightApi.isShown(element) };
        for (const form of Object.keys(textForms)) {
            const entries = pageScrollTextIndex(form);
            const match = highlightApi.findUniqueTextEntry(entries, sourceText, blockText, options);
            if (match) return { element: match.element, isLeftOut: textForms[form], form };
            // Found more than once: the other form must not decide which one it is.
            if (requireBlockContext && entries.some(({ text }) => text.includes(needle))) return null;
        }
        return null;
    }

    function applyPageSpokenHighlight(sourceText, blockText) {
        if (!highlightApi?.findUniqueTextEntry ||
            !highlightApi?.findSentenceInElement ||
            !highlightApi?.applySpokenHighlight) {
            clearPageSpokenHighlight();
            return;
        }
        const match = findOnPage(sourceText, blockText, true);
        if (!match?.element) {
            clearPageSpokenHighlight();
            return;
        }
        const rangeOf = highlightApi.findSentenceInElement(
            match.element, sourceText, match.isLeftOut);
        const range = rangeOf?.();
        if (!range) {
            clearPageSpokenHighlight();
            return;
        }
        // Skip inaccessible / hidden content — never paint into display:none.
        const style = match.element.ownerDocument?.defaultView
            ?.getComputedStyle?.(match.element);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) {
            clearPageSpokenHighlight();
            return;
        }
        highlightApi.applySpokenHighlight(document, range);
        activePageHighlight = {
            sourceText,
            blockText,
            element: match.element,
            rangeOf,
        };
    }

    /** Marks the characters `from` to `to` of the marked sentence, or none (#415). */
    function markSpokenWord({ from, to }) {
        if (!activePageHighlight) return;
        activePageHighlight.word = { from, to };
        const isPlace = Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to > from;
        let range = null;
        try {
            range = isPlace ? activePageHighlight.rangeOf(from, to) : null;
        } catch { /* The page has just changed: the sentence is looked for again. */ }
        highlightApi.applySpokenWord(range);
    }

    function isExtensionOwnedDomMutation(record) {
        const layerId = highlightApi?.HIGHLIGHT_LAYER_ID ||
            'kokoro-spoken-highlight-layer';
        const styleId = highlightApi?.HIGHLIGHT_STYLE_ID ||
            'kokoro-spoken-highlight-style';
        const parent = record.target.nodeType === Node.ELEMENT_NODE
            ? record.target : record.target.parentElement;
        if (parent?.closest?.('#kokoro-overlay-container') ||
            parent?.closest?.('#' + layerId) ||
            parent?.id === layerId ||
            parent?.id === styleId) {
            return true;
        }
        const nodes = [...record.addedNodes, ...record.removedNodes];
        return nodes.some((node) => {
            if (node.nodeType !== Node.ELEMENT_NODE) return false;
            return node.id === layerId || node.id === styleId ||
                !!node.closest?.('#' + layerId);
        });
    }

    function mutationTouchesNode(record, node) {
        if (!node) return true;
        if (!node.isConnected) return true;
        const target = record.target.nodeType === Node.ELEMENT_NODE
            ? record.target : record.target.parentElement;
        if (!target) return true;
        if (node === target || node.contains(target) || target.contains(node)) {
            return true;
        }
        return [...record.addedNodes, ...record.removedNodes].some((changed) => {
            if (changed.nodeType !== Node.ELEMENT_NODE &&
                changed.nodeType !== Node.TEXT_NODE) {
                return false;
            }
            const el = changed.nodeType === Node.ELEMENT_NODE
                ? changed : changed.parentElement;
            if (!el) return false;
            return node === el || node.contains(el) || el.contains(node);
        });
    }

    /**
     * Rematch even when the prior element was replaced (SPA re-render);
     * applyPageSpokenHighlight fail-closes when no unique match remains.
     */
    function highlightOnPageAgain() {
        const { sourceText, blockText, word } = activePageHighlight;
        applyPageSpokenHighlight(sourceText, blockText);
        if (word) markSpokenWord(word); // The player sends each word only once (#415).
    }

    function scheduleHighlightRevalidation() {
        if (!activePageHighlight || highlightMutationRaf) return;
        const view = document.defaultView;
        if (!view?.requestAnimationFrame) {
            highlightOnPageAgain();
            return;
        }
        highlightMutationRaf = view.requestAnimationFrame(() => {
            highlightMutationRaf = 0;
            if (activePageHighlight) highlightOnPageAgain();
        });
    }

    function handleSourceDomMutations(records) {
        const relevant = records.filter((record) =>
            !isExtensionOwnedDomMutation(record));
        if (!relevant.length) return;
        scrollTextIndexes = {};
        if (!activePageHighlight) return;
        if (!activePageHighlight.element?.isConnected ||
            relevant.some((record) =>
                mutationTouchesNode(record, activePageHighlight.element))) {
            // Text rematch when the spoken element (or its connectivity) changed.
            scheduleHighlightRevalidation();
        } else if (highlightApi?.refreshSpokenHighlightGeometry) {
            // Sibling/layout churn can move the spoken range without touching
            // it — refresh fixed rect geometry only; do not rematch text.
            highlightApi.refreshSpokenHighlightGeometry();
        }
    }

    function nestedItemLists(element) {
        if (!element.closest('li') || !highlightApi?.isNestedItemList) return [];
        return [...element.querySelectorAll('ul, ol')]
            .filter(list => highlightApi.isNestedItemList(list));
    }

    /** Scroll only if the spoken text is not comfortably in view already. */
    function scrollToSpokenText({ element, isLeftOut, form }, sourceText) {
        const viewportHeight = window.innerHeight;
        let rect = element.getBoundingClientRect();
        let isTall = false;
        if (nestedItemLists(element).length || hasSearchableDescendant(element, form)) {
            // The element's own text can be far from the middle of its inner blocks.
            isTall = rect.bottom - rect.top > viewportHeight;
            rect = highlightApi.findSentenceRangeInElement(
                element, sourceText, isLeftOut)?.getBoundingClientRect() || rect;
        }
        // Comfort zone: the middle 40% of the screen.
        if (rect.top >= viewportHeight * 0.3 && rect.bottom <= viewportHeight * 0.7) return;
        if (isTall) {
            window.scrollBy({ top: rect.top - viewportHeight / 2, behavior: 'smooth' });
        } else {
            element.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }

    function hasSearchableDescendant(element, form) {
        const selector = textSelectorIn(element, form);
        if (!element.querySelector(selector)) return false;
        // A parent list item has its own sentence next to its nested items.
        const lists = nestedItemLists(element);
        return !lists.length || [...element.querySelectorAll(selector)]
            .some(inner => !lists.some(list => list.contains(inner)) &&
                highlightApi.readablePageText(inner));
    }

    // Another width can show other parts of the page, and the observer does not see that.
    window.addEventListener('resize', () => { delete scrollTextIndexes.selection; });

    function pageScrollTextIndex(form) {
        if (!scrollTextObserver) {
            scrollTextObserver = new MutationObserver((records) => {
                handleSourceDomMutations(records);
            });
            scrollTextObserver.observe(document.body, {
                childList: true,
                characterData: true,
                // Accordion/tab hide/show and style reflow can move spoken text
                // without childList/characterData churn (#199).
                attributes: true,
                attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'open'],
                subtree: true,
            });
        }

        // MutationObserver callbacks are asynchronous. A message may arrive
        // before their delivery, so account for changes already queued.
        const pending = scrollTextObserver.takeRecords();
        if (pending.length) handleSourceDomMutations(pending);

        // Reading the page again can change which references were removed.
        const footnoteIds = globalThis.kokoroFootnoteIds || null;
        if (scrollTextFootnoteIds !== footnoteIds) {
            scrollTextFootnoteIds = footnoteIds;
            leftOutOfArticle = highlightApi.leftOutOfArticle(footnoteIds);
            scrollTextIndexes = {};
        }

        if (!scrollTextIndexes[form]) {
            scrollTextIndexes[form] = [...document.querySelectorAll(`body, ${BLOCK_ELEMENTS}`)]
                .filter(el => !el.closest('#kokoro-overlay-container') && isSearched[form](el))
                .flatMap(el => {
                    // Large article/wrapper ancestors include a smaller searchable
                    // paragraph or text-bearing element. Only the text beside it
                    // is their own.
                    if (hasSearchableDescendant(el, form)) {
                        return highlightApi.looseTexts(el, textSelectorIn(el, form), textForms[form],
                            form === 'selection')
                            .map(text => ({ element: el, text }));
                    }
                    return [{ element: el, text: highlightApi.readablePageText(el, textForms[form]) }];
                })
                .filter(entry => entry.text);
        }
        return scrollTextIndexes[form];
    }

    window.addEventListener('message', (event) => {
        if (!isTrustedOverlayIframeMessage(event)) {
            return;
        }
        if (event.data === 'CLOSE_KOKORO_PLAYER') {
            removeOverlayContainer();
        } else if (event.data === 'KOKORO_PLAYER_READY') {
            const container = document.getElementById('kokoro-overlay-container');
            if (container) {
                container.style.opacity = '1';
                postOverlayState(container);
            }
        } else if (event.data && event.data.action === 'KOKORO_DRAG_START') {
            startOverlayDrag();
        } else if (event.data && event.data.action === 'KOKORO_DRAG_MOVE') {
            if (typeof event.data.dx === 'number' && typeof event.data.dy === 'number') {
                onOverlayDragMove(event.data.dx, event.data.dy);
            }
        } else if (event.data && event.data.action === 'KOKORO_DRAG_END') {
            endOverlayDrag();
        } else if (event.data && event.data.action === 'KOKORO_SET_COLLAPSED') {
            setOverlayCollapsed(!!event.data.collapsed);
        } else if (event.data && event.data.action === 'KOKORO_SCROLL_TO_BLOCK') {
            const sourceText = scrollNormalize(event.data.text);
            const blockText = scrollNormalize(event.data.blockText);
            if (!sourceText) return;

            // Snapshot only the smallest text-bearing elements. Paragraph
            // context disambiguates short sentences, and all later sentences
            // reuse the same normalized text until the source page changes.
            // Never guess which short or duplicated phrase is being read.
            const match = findOnPage(sourceText, blockText, true) || findOnPage(sourceText, blockText, false);
            if (match) scrollToSpokenText(match, sourceText);
        } else if (event.data && event.data.action === 'KOKORO_HIGHLIGHT_ON_PAGE') {
            applyPageSpokenHighlight(event.data.text, event.data.blockText);
        } else if (event.data && event.data.action === 'KOKORO_HIGHLIGHT_WORD_ON_PAGE') {
            markSpokenWord(event.data);
        } else if (event.data && event.data.action === 'KOKORO_CLEAR_PAGE_HIGHLIGHT') {
            clearPageSpokenHighlight();
        }
    });

    // --- Floating Microphone Button Logic (#11) ---
    // Survival rule: while selected text is non-empty and Floating mic is enabled,
    // the control follows the selection focus endpoint (scroll / selectionchange /
    // resize). It dismisses when the selection is cleared, the mic is used, or the
    // setting is turned off. Auto-scroll that fires `scroll` therefore repositions
    // (rAF-coalesced, no storage spam) rather than surprising-dismiss.
    // Deferral: pages that transform html/body can retarget `position:fixed`; a
    // transform-proof containing block needs a larger overlay architecture (#11 follow-up).

    const micPosApi = globalThis.KokoroFloatingMicPosition;
    let floatBtn = null;
    let lastSelection = "";
    let selectionChangeTimer = null;
    let hideTimer = null;
    let scrollRepositionRaf = null;
    let selectionGeneration = 0;
    let showFloatingMicCached = true;

    function createFloatingButton() {
        const btn = document.createElement('div');
        btn.id = 'kokoro-float-btn';
        // Style matches the screenshot: dark circle with white microphone
        btn.innerHTML = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="white" width="18px" height="18px">
        <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z"/>
        <path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z"/>
    </svg>
    `;
        const btnSize = (micPosApi && micPosApi.FLOAT_MIC_BTN_SIZE) || 36;
        btn.style.position = 'fixed';
        btn.style.zIndex = '2147483646';
        btn.style.width = `${btnSize}px`;
        btn.style.height = `${btnSize}px`;
        btn.style.borderRadius = '50%';
        btn.style.backgroundColor = '#333';
        btn.style.display = 'flex';
        btn.style.justifyContent = 'center';
        btn.style.alignItems = 'center';
        btn.style.cursor = 'pointer';
        btn.style.boxShadow = '0 2px 5px rgba(0,0,0,0.3)';
        btn.style.transition = 'opacity 0.2s, transform 0.2s';
        btn.style.opacity = '0'; // Start hidden
        btn.style.pointerEvents = 'none'; // Prevent interaction while hidden

        btn.addEventListener('mousedown', (e) => {
            // Prevent clearing selection
            e.preventDefault();
            e.stopPropagation();
        });

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (lastSelection) {
                const selection = window.getSelection();
                const content = selection.toString().trim() === lastSelection ? selectionBlocks(selection) : [];
                browser.runtime.sendMessage({ action: "REQUEST_TTS", text: lastSelection, content });
                removeFloatingButton();
                // Clear selection visually to indicate action taken
                selection.removeAllRanges();
            }
        });

        document.body.appendChild(btn);
        return btn;
    }

    function getFloatingMicViewport() {
        return {
            viewportWidth: window.innerWidth || document.documentElement.clientWidth || 0,
            viewportHeight: window.innerHeight || document.documentElement.clientHeight || 0
        };
    }

    function cancelHideTimer() {
        if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
    }

    function updateFloatingButton(endRect) {
        if (!micPosApi) return;
        const pos = micPosApi.computeFloatingMicPosition(endRect, getFloatingMicViewport());
        if (!pos) return;

        cancelHideTimer();

        if (!floatBtn) {
            floatBtn = createFloatingButton();
        }

        floatBtn.style.top = `${pos.top}px`;
        floatBtn.style.left = `${pos.left}px`;

        // Ensure display is correct before transition
        floatBtn.style.display = 'flex';

        // Small delay to allow transition
        requestAnimationFrame(() => {
            if (!floatBtn) return;
            floatBtn.style.opacity = '1';
            floatBtn.style.pointerEvents = 'auto';
            floatBtn.style.transform = 'scale(1)';
        });
    }

    function removeFloatingButton() {
        if (floatBtn) {
            floatBtn.style.opacity = '0';
            floatBtn.style.transform = 'scale(0.8)';
            floatBtn.style.pointerEvents = 'none';
            cancelHideTimer();
            // Hide after transition; cancelled if the button is reused for a new selection
            hideTimer = setTimeout(() => {
                hideTimer = null;
                if (floatBtn) {
                    floatBtn.style.display = 'none';
                }
            }, 200);
        }
    }

    async function refreshShowFloatingMicSetting() {
        try {
            const settings = await browser.storage.sync.get('showFloatingButton');
            showFloatingMicCached = settings.showFloatingButton !== false;
        } catch {
            showFloatingMicCached = true;
        }
        return showFloatingMicCached;
    }

    function repositionFloatingMicFromLiveSelection() {
        if (!showFloatingMicCached || !micPosApi) {
            removeFloatingButton();
            return;
        }
        const selection = window.getSelection();
        const text = selection ? selection.toString().trim() : '';
        if (!text) {
            lastSelection = '';
            removeFloatingButton();
            return;
        }
        lastSelection = text;
        try {
            const endRect = micPosApi.getSelectionFocusClientRect(selection);
            if (endRect) {
                updateFloatingButton(endRect);
            }
        } catch (e) {
            console.log('Selection range error:', e);
        }
    }

    function scheduleFloatingMicReposition() {
        if (scrollRepositionRaf) return;
        scrollRepositionRaf = requestAnimationFrame(() => {
            scrollRepositionRaf = null;
            repositionFloatingMicFromLiveSelection();
        });
    }

    async function handleSelection() {
        const generation = ++selectionGeneration;
        const selection = window.getSelection();
        const text = selection ? selection.toString().trim() : '';

        if (text.length > 0) {
            const enabled = await refreshShowFloatingMicSetting();
            // Discard superseded handlers (selection changed / cleared during await).
            if (generation !== selectionGeneration) return;
            const live = window.getSelection();
            const liveText = live ? live.toString().trim() : '';
            if (liveText !== text) {
                // Selection moved while we awaited storage; newest handler owns the update.
                return;
            }
            if (!enabled) {
                lastSelection = '';
                removeFloatingButton();
                return;
            }

            lastSelection = text;
            try {
                if (!live.rangeCount || !micPosApi) return;
                const endRect = micPosApi.getSelectionFocusClientRect(live);
                if (endRect) {
                    updateFloatingButton(endRect);
                }
            } catch (e) {
                console.log('Selection range error:', e);
            }
        } else {
            if (generation !== selectionGeneration) return;
            removeFloatingButton();
            lastSelection = '';
        }
    }

    function scheduleSelectionHandle() {
        const delay = (micPosApi && micPosApi.FLOAT_MIC_SELECTION_THROTTLE_MS) || 100;
        if (selectionChangeTimer) {
            clearTimeout(selectionChangeTimer);
        }
        selectionChangeTimer = setTimeout(() => {
            selectionChangeTimer = null;
            void handleSelection();
        }, delay);
    }

    void refreshShowFloatingMicSetting();

    if (browser.storage && browser.storage.onChanged && browser.storage.onChanged.addListener) {
        browser.storage.onChanged.addListener((changes, area) => {
            if (area !== 'sync' && area !== 'local') return;
            if (!Object.prototype.hasOwnProperty.call(changes, 'showFloatingButton')) return;
            const change = changes.showFloatingButton;
            const action = (micPosApi && micPosApi.showFloatingButtonChangeAction)
                ? micPosApi.showFloatingButtonChangeAction(change)
                : (change && change.newValue === false
                    ? 'hide'
                    : (change && change.oldValue === false ? 'restore' : 'noop'));
            showFloatingMicCached = action !== 'hide';
            if (action === 'hide') {
                lastSelection = '';
                removeFloatingButton();
            } else if (action === 'restore') {
                // Selection may still be alive after the popup closes; no selectionchange
                // is guaranteed, so re-evaluate/reposition from the live selection.
                scheduleFloatingMicReposition();
            }
        });
    }

    document.addEventListener('mouseup', (e) => {
        // If clicking the button itself, don't handle selection (handled by button click)
        if (floatBtn && floatBtn.contains(e.target)) return;

        // Delay slightly to let selection update
        setTimeout(() => { void handleSelection(); }, 10);
    });

    document.addEventListener('keyup', (e) => {
        if (e.key === 'Shift' || e.key.startsWith('Arrow')) {
            setTimeout(() => { void handleSelection(); }, 10);
        }
    });

    // Keyboard / touch selection extensions that do not fire mouseup or Shift/Arrow keyup.
    document.addEventListener('selectionchange', () => {
        scheduleSelectionHandle();
    });

    // Follow focus endpoint while alive; coalesce to animation frames and skip storage.
    document.addEventListener('scroll', () => {
        if (floatBtn && floatBtn.style.opacity === '1' && lastSelection) {
            scheduleFloatingMicReposition();
        }
    }, { passive: true, capture: true });

    window.addEventListener('resize', () => {
        if (floatBtn && floatBtn.style.opacity === '1' && lastSelection) {
            scheduleFloatingMicReposition();
        }
    });

    window.addEventListener('orientationchange', () => {
        if (floatBtn && floatBtn.style.opacity === '1' && lastSelection) {
            scheduleFloatingMicReposition();
        }
    });
}
