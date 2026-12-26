/**
 * @jest-environment jsdom
 */

import { Readability } from '@mozilla/readability';

describe('content.js parseArticle', () => {
    let parseArticle;
    let respondToArticleRequest;

    beforeAll(() => {
        // Setup globals BEFORE requiring content.js because content.js executes top-level code
        global.Readability = Readability;
        require('../overlay-position.js');
        require('../floating-mic-position.js');
        require('../page-spoken-highlight.js');

        global.browser = {
            runtime: {
                onMessage: {
                    addListener: jest.fn()
                },
                getURL: jest.fn((path) => `chrome-extension://kokoro-test/${path}`)
            },
            storage: {
                local: {
                    get: jest.fn(() => Promise.resolve({})),
                    set: jest.fn(() => Promise.resolve())
                }
            }
        };

        // Check if module is defined (it is in Jest/Node)
        // require content.js now
        const contentModule = require('../content.js');
        parseArticle = contentModule.parseArticle;
        respondToArticleRequest = contentModule.respondToArticleRequest;
    });

    beforeEach(() => {
        // Reset DOM before each test
        document.body.innerHTML = '';
        jest.clearAllMocks();
    });

    test('article response helper sends a completed result', async () => {
        const sendResponse = jest.fn();
        await respondToArticleRequest(async () => ({ text: 'Hello', content: [] }), sendResponse);
        expect(sendResponse).toHaveBeenCalledTimes(1);
        expect(sendResponse).toHaveBeenCalledWith({ text: 'Hello', content: [] });
    });

    test('article response helper maps an internally caught Readability failure to an error', async () => {
        const sendResponse = jest.fn();
        await respondToArticleRequest(async () => ({ text: null }), sendResponse);
        expect(sendResponse).toHaveBeenCalledTimes(1);
        expect(sendResponse).toHaveBeenCalledWith({ error: 'Could not extract article text.' });
    });

    test('article response helper maps empty parsed text to a failure without hanging', async () => {
        const sendResponse = jest.fn();
        await respondToArticleRequest(async () => ({ text: '' }), sendResponse);
        expect(sendResponse).toHaveBeenCalledWith({ error: 'Could not extract article text.' });
    });

    test('article response helper replies on asynchronous parser failure', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const sendResponse = jest.fn();
            await respondToArticleRequest(async () => {
                throw new Error('Cannot clone page');
            }, sendResponse);
            expect(sendResponse).toHaveBeenCalledTimes(1);
            expect(sendResponse).toHaveBeenCalledWith({ error: 'Could not extract article text.' });
            expect(errorSpy).toHaveBeenCalledWith('Kokoro: article extraction failed', expect.any(Error));
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('article response helper replies on synchronous parser exceptions', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const sendResponse = jest.fn();
            await respondToArticleRequest(() => { throw new Error('Bad DOM'); }, sendResponse);
            expect(sendResponse).toHaveBeenCalledWith({ error: 'Could not extract article text.' });
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('should extract simple paragraph text', async () => {
        // Setup mock document content
        document.body.innerHTML = `
            <article>
                <h1>Title</h1>
                <p>First paragraph.</p>
                <p>Second paragraph.</p>
            </article>
        `;

        const result = await parseArticle(document);

        expect(result).not.toBeNull();
        expect(result.text).toContain('First paragraph.');
        expect(result.text).toContain('Second paragraph.');
        expect(result.content.length).toBeGreaterThan(0);
    });

    test('should handle footnotes by replacing with span', async () => {
        document.body.innerHTML = `
            <article>
                <p>Text with footnote<a href="#fn1">[1]</a>.</p>
                <div id="fn1">This is the footnote content.</div>
            </article>
        `;

        const result = await parseArticle(document);

        // Check if logic processed the footnote. 
        // Note: Readability might strip the div#fn1 if it's not considered main content.
        // But if it is inside article, it might be.
        // However, the footnote logic querySelectors from 'articleDoc' which comes from Readability parse.

        const footnoteSpan = result.content.find(b => b.html && b.html.includes('footnote-ref'));
        // If Readability preserves the link, our logic converts it.
        // Depending on Readability implementation, simple setup might fail if it deems "This is the footnote content" as not content.
    });

    test('an article without paragraphs has text, one without readable blocks does not (#357)', async () => {
        const items = Array.from({ length: 12 }, (_, i) =>
            `<li>Tip number ${i + 1} is a full sentence, with commas, clauses, and useful detail.</li>`).join('');
        document.body.innerHTML = `<article><h1>Ten tips</h1><h2>For the garden</h2><ul>${items}</ul></article>`;
        const sendResponse = jest.fn();
        await respondToArticleRequest(() => parseArticle(document), sendResponse);
        const [answer] = sendResponse.mock.calls[0];
        expect(answer.error).toBeUndefined();
        expect(answer.content.filter(b => b.type === 'list-item')).toHaveLength(12);
        expect(answer.text).toContain('Tip number 12');

        document.body.innerHTML = '<article><pre><code>' + 'let a = 1; '.repeat(60) + '</code></pre></article>';
        expect((await parseArticle(document)).text).toBeFalsy();
    });

    test('should ignore promos', async () => {
        document.body.innerHTML = `
            <article>
                <p>Real content.</p>
                <p class="subscribe">Subscribe to our newsletter!</p>
            </article>
        `;

        const result = await parseArticle(document);
        // The subscribe para should ideally be marked as 'silent' or excluded.
        const promo = result.content.find(b => b.content === 'Subscribe to our newsletter!');
        expect(promo).toBeDefined();
        expect(promo.type).toBe('silent');
    });

    test('should extract images', async () => {
        document.body.innerHTML = `
            <article>
                <p>Text</p>
                <img src="http://example.com/image.jpg" />
            </article>
        `;

        const result = await parseArticle(document);
        const img = result.content.find(b => b.type === 'image');
        expect(img).toBeDefined();
        expect(img.src).toBe('http://example.com/image.jpg');
    });

    test('should keep commas inside srcset image addresses', async () => {
        document.body.innerHTML = `
            <article>
                <p>This is a substantial paragraph of text so that Readability keeps the image that follows it as part of the article.</p>
                <img src="https://res.cloudinary.com/demo/image/upload/w_400,c_fill/dog.jpg"
                     srcset="https://res.cloudinary.com/demo/image/upload/w_400,c_fill/dog.jpg 400w,
                             https://res.cloudinary.com/demo/image/upload/w_800,c_fill/dog.jpg 800w">
                <p>Another paragraph to provide context and length to the article content.</p>
            </article>
        `;

        const result = await parseArticle(document);
        const img = result.content.find(b => b.type === 'image');
        expect(img).toBeDefined();
        expect(img.src).toBe('https://res.cloudinary.com/demo/image/upload/w_800,c_fill/dog.jpg');
    });

    test('should handle nested lists', async () => {
        document.body.innerHTML = `
            <article>
                <ul>
                    <li>Outer 1
                        <ul>
                            <li>Inner 1.1</li>
                        </ul>
                    </li>
                </ul>
            </article>
        `;

        const result = await parseArticle(document);
        // We should skip checking depth if Readability flattens it,
        // but let's check if we at least found the items.
        const listItems = result.content.filter(b => b.type === 'list-item');
        expect(listItems.length).toBeGreaterThanOrEqual(1);
    });

    test('should handle tables and figures', async () => {
        document.body.innerHTML = `
            <article>
                <h1>Article with Table</h1>
                <p>This is a substantial paragraph of text to ensure Readability considers this a valid article and doesn't strip the following content as boilerplate or noise.</p>
                <table>
                    <tr><th>Header 1</th><th>Header 2</th></tr>
                    <tr><td>Cell 1</td><td>Cell 2</td></tr>
                    <tr><td>Cell 3</td><td>Cell 4</td></tr>
                </table>
                <p>Another paragraph to provide context and length to the article content.</p>
                <figure>
                    <img src="fig.jpg">
                    <figcaption>Caption Text</figcaption>
                </figure>
            </article>
        `;

        const result = await parseArticle(document);
        const table = result.content.find(b => b.type === 'html' && b.html.includes('table'));
        expect(table).toBeDefined();
    });

    function extensionOverlayOrigin() {
        const url = new URL(browser.runtime.getURL('overlay.html'));
        if (url.origin && url.origin !== 'null') {
            return url.origin;
        }
        return `${url.protocol}//${url.host}`;
    }

    function postFromOverlayIframe(iframe, data, origin) {
        window.dispatchEvent(new MessageEvent('message', {
            data,
            source: iframe.contentWindow,
            origin: origin || extensionOverlayOrigin()
        }));
    }

    /** Host page + overlay iframe for origin-page highlight tests (#199). */
    function mountHighlightHost(bodyHtml) {
        document.body.innerHTML = `
            <div id="kokoro-overlay-container"><iframe id="kokoro-player-frame"></iframe></div>
            ${bodyHtml}`;
        const iframe = document.getElementById('kokoro-player-frame');
        iframe.src = browser.runtime.getURL('overlay.html');
        return iframe;
    }

    function stubHighlightClientRects() {
        const originalRects = Range.prototype.getClientRects;
        Range.prototype.getClientRects = function getClientRects() {
            return [{
                top: 10, left: 20, width: 80, height: 12,
                bottom: 22, right: 100, toJSON() { return this; },
            }];
        };
        return () => { Range.prototype.getClientRects = originalRects; };
    }

    async function withMockRaf(run) {
        const raf = [];
        const view = document.defaultView;
        const originalRaf = view.requestAnimationFrame;
        view.requestAnimationFrame = (cb) => {
            raf.push(cb);
            return raf.length;
        };
        try {
            // Await so MutationObserver/async work still sees the stubbed rAF.
            return await run(raf);
        } finally {
            view.requestAnimationFrame = originalRaf;
        }
    }

    /** Shared floating-overlay DOM + viewport for postMessage bridge tests. */
    function mountOverlayPlayerFixture({ mode = 'popup', style = '' } = {}) {
        const posApi = globalThis.KokoroOverlayPosition;
        Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

        const styleAttr = style ? ` style="${style}"` : '';
        document.body.innerHTML = `
            <div id="kokoro-overlay-container" data-mode="${mode}" data-collapsed="0"${styleAttr}>
                <iframe id="kokoro-player-frame"></iframe>
            </div>
        `;
        const container = document.getElementById('kokoro-overlay-container');
        const iframe = document.getElementById('kokoro-player-frame');
        iframe.src = browser.runtime.getURL('overlay.html');
        iframe.contentWindow.postMessage = jest.fn();
        return { posApi, container, iframe };
    }

    test('should handle auto-scroll message', async () => {
        document.body.innerHTML = `
            <div id="kokoro-overlay-container"><iframe id="kokoro-player-frame"></iframe></div>
            <div id="kokoro-main-content">
                <p>Paragraph 1</p>
                <p id="target">Target Text</p>
                <p>Paragraph 3</p>
            </div>
        `;

        const iframe = document.getElementById('kokoro-player-frame');
        iframe.src = browser.runtime.getURL('overlay.html');
        const targetEl = document.getElementById('target');
        targetEl.scrollIntoView = jest.fn();

        const scrollPayload = {
            action: 'KOKORO_SCROLL_TO_BLOCK',
            text: 'Target Text'
        };
        postFromOverlayIframe(iframe, scrollPayload);

        // We need to wait for the message handler to run
        // and we might need to mock getBoundingClientRect for the visibility check
        targetEl.getBoundingClientRect = jest.fn(() => ({
            top: -100, // Force scroll by being above zone
            bottom: -50,
            height: 50
        }));

        // Dispatch again with mocks ready
        postFromOverlayIframe(iframe, scrollPayload);

        expect(targetEl.scrollIntoView).toHaveBeenCalled();
    });

    test('auto-scroll matches unnormalized source text across inline DOM nodes', () => {
        document.body.innerHTML = `
            <div id="kokoro-overlay-container"><iframe id="kokoro-player-frame"></iframe></div>
            <article>
                <p id="other">The sample weighed 5 kg in a different batch.</p>
                <p id="target">On Nov 8, the parcel weighed <strong>5 kg</strong>,
                    and the inspector logged it.</p>
            </article>`;
        const iframe = document.getElementById('kokoro-player-frame');
        iframe.src = browser.runtime.getURL('overlay.html');
        const target = document.getElementById('target');
        const other = document.getElementById('other');
        target.scrollIntoView = jest.fn();
        other.scrollIntoView = jest.fn();
        target.getBoundingClientRect = jest.fn(() => ({ top: -120, bottom: -50 }));
        other.getBoundingClientRect = jest.fn(() => ({ top: -120, bottom: -50 }));

        postFromOverlayIframe(iframe, {
            action: 'KOKORO_SCROLL_TO_BLOCK',
            text: 'On Nov 8, the parcel weighed 5 kg, and the inspector logged it.',
            blockText: 'On Nov 8, the parcel weighed 5 kg, and the inspector logged it.'
        });
        expect(target.scrollIntoView).toHaveBeenCalledTimes(1);
        expect(other.scrollIntoView).not.toHaveBeenCalled();

        // A speech-normalized phrase should not be used to search the page.
        postFromOverlayIframe(iframe, {
            action: 'KOKORO_SCROLL_TO_BLOCK',
            text: 'On November eighth, the parcel weighed five kilograms',
            blockText: 'On November eighth, the parcel weighed five kilograms'
        });
        expect(target.scrollIntoView).toHaveBeenCalledTimes(1);
    });

    test('auto-scroll disambiguates short repeated phrases using paragraph context', () => {
        document.body.innerHTML = `
            <div id="kokoro-overlay-container"><iframe id="kokoro-player-frame"></iframe></div>
            <p id="wrong">This container weighed 5 kg yesterday.</p>
            <p id="right">The second container weighed 5 kg today.</p>`;
        const iframe = document.getElementById('kokoro-player-frame');
        iframe.src = browser.runtime.getURL('overlay.html');
        const wrong = document.getElementById('wrong');
        const right = document.getElementById('right');
        wrong.scrollIntoView = jest.fn();
        right.scrollIntoView = jest.fn();
        right.getBoundingClientRect = jest.fn(() => ({ top: -120, bottom: -50 }));
        postFromOverlayIframe(iframe, {
            action: 'KOKORO_SCROLL_TO_BLOCK',
            text: '5 kg',
            blockText: 'The second container weighed 5 kg today.'
        });
        expect(right.scrollIntoView).toHaveBeenCalledTimes(1);
        expect(wrong.scrollIntoView).not.toHaveBeenCalled();
    });

    test('auto-scroll skips ambiguous copies and short substring false positives', () => {
        document.body.innerHTML = `
            <div id="kokoro-overlay-container"><iframe id="kokoro-player-frame"></iframe></div>
            <p id="first">The parcel weighed 5 kg.</p>
            <p id="second">The parcel weighed 5 kg.</p>
            <p id="unrelated">Yesterday went well.</p>`;
        const iframe = document.getElementById('kokoro-player-frame');
        iframe.src = browser.runtime.getURL('overlay.html');
        for (const id of ['first', 'second', 'unrelated']) {
            const element = document.getElementById(id);
            element.scrollIntoView = jest.fn();
            element.getBoundingClientRect = jest.fn(() => ({ top: -150, bottom: -80 }));
        }
        postFromOverlayIframe(iframe, {
            action: 'KOKORO_SCROLL_TO_BLOCK',
            text: 'The parcel weighed 5 kg.',
            blockText: 'The parcel weighed 5 kg.'
        });
        postFromOverlayIframe(iframe, {
            action: 'KOKORO_SCROLL_TO_BLOCK', text: 'Yes'
        });
        for (const id of ['first', 'second', 'unrelated']) {
            expect(document.getElementById(id).scrollIntoView).not.toHaveBeenCalled();
        }
    });

    test('highlight-on-page rematches when the spoken element is replaced', async () => {
        const iframe = mountHighlightHost(
            '<div id="root"><p id="target">SPA spoken sentence stays.</p></div>');
        const restoreRects = stubHighlightClientRects();
        const mark = jest.spyOn(globalThis.KokoroPageSpokenHighlight, 'applySpokenWord');
        await withMockRaf(async (raf) => {
            postFromOverlayIframe(iframe, {
                action: 'KOKORO_HIGHLIGHT_ON_PAGE',
                text: 'SPA spoken sentence stays.',
                blockText: 'SPA spoken sentence stays.',
            });
            postFromOverlayIframe(iframe, { action: 'KOKORO_HIGHLIGHT_WORD_ON_PAGE', from: 4, to: 10 });
            expect(document.getElementById('kokoro-spoken-highlight-layer')).not.toBeNull();
            // SPA re-render replaces the paragraph with an equivalent node.
            document.getElementById('root').innerHTML =
                '<p id="target2">SPA spoken sentence stays.</p>';
            await Promise.resolve();
            expect(raf.length).toBe(1);
            raf[0]();
            expect(document.getElementById('kokoro-spoken-highlight-layer')).not.toBeNull();
            expect(document.getElementById('target2').textContent)
                .toBe('SPA spoken sentence stays.');
            // The player sends a word only once (#415).
            const word = mark.mock.calls.at(-1)[0];
            expect(word.toString()).toBe('spoken');
            expect(document.getElementById('target2').contains(word.startContainer)).toBe(true);
        });
        mark.mockRestore();
        restoreRects();
    });

    test('the spoken word is marked inside the marked sentence only (#415)', () => {
        const iframe = mountHighlightHost('<p id="target">First one. The <b>Dr. Sm</b>ith pays.</p>');
        const mark = jest.spyOn(globalThis.KokoroPageSpokenHighlight, 'applySpokenWord');
        const post = (action, data) => {
            mark.mockClear();
            postFromOverlayIframe(iframe, { action, ...data });
            return mark.mock.calls.at(-1)?.[0]?.toString();
        };
        const word = (from, to) => post('KOKORO_HIGHLIGHT_WORD_ON_PAGE', { from, to });
        const restoreRects = stubHighlightClientRects();
        post('KOKORO_CLEAR_PAGE_HIGHLIGHT');
        mark.mockClear();
        word(8, 13);
        expect(mark).not.toHaveBeenCalled(); // no sentence is marked
        const text = 'The Dr. Smith pays.';
        post('KOKORO_HIGHLIGHT_ON_PAGE', { text, blockText: 'First one. ' + text });
        expect(word(8, 13)).toBe('Smith');
        for (const [from, to] of [[], [-2, 3], [3, 3], [0, 99], ['0', 3], [0.5, 3]]) {
            expect(word(from, to)).toBeUndefined();
            expect(mark).toHaveBeenCalledWith(null);
        }
        post('KOKORO_CLEAR_PAGE_HIGHLIGHT');
        word(8, 13);
        expect(mark).not.toHaveBeenCalledWith(expect.any(Range));
        mark.mockRestore();
        restoreRects();
    });

    test('highlight-on-page keeps paint across unrelated DOM text mutations', async () => {
        const iframe = mountHighlightHost(`
            <p id="target">Stable spoken sentence here.</p>
            <div id="clock">12:00</div>`);
        const restoreRects = stubHighlightClientRects();
        await withMockRaf(async (raf) => {
            postFromOverlayIframe(iframe, {
                action: 'KOKORO_HIGHLIGHT_ON_PAGE',
                text: 'Stable spoken sentence here.',
                blockText: 'Stable spoken sentence here.',
            });
            expect(document.getElementById('kokoro-spoken-highlight-layer')).not.toBeNull();
            document.getElementById('clock').textContent = '12:01';
            await Promise.resolve();
            // Unrelated mutation must not clear/rematch — only geometry refresh
            // (ResizeObserver may also schedule a coalesced layout raf).
            expect(document.getElementById('kokoro-spoken-highlight-layer')).not.toBeNull();
            expect(raf.length).toBeGreaterThanOrEqual(1);
            raf.forEach((cb) => cb());
            expect(document.getElementById('kokoro-spoken-highlight-layer')).not.toBeNull();
            expect(document.getElementById('target').textContent)
                .toBe('Stable spoken sentence here.');
        });
        restoreRects();
    });

    test('highlight-on-page clears when original block context is gone', () => {
        const iframe = mountHighlightHost(
            '<p id="other">Different context. The train leaves at noon.</p>');
        const restoreRects = stubHighlightClientRects();
        try {
            postFromOverlayIframe(iframe, {
                action: 'KOKORO_HIGHLIGHT_ON_PAGE',
                text: 'The train leaves at noon.',
                blockText: 'Original context. The train leaves at noon.',
            });
            expect(document.getElementById('kokoro-spoken-highlight-layer')).toBeNull();
            expect(document.getElementById('other').innerHTML)
                .toBe('Different context. The train leaves at noon.');
        } finally {
            restoreRects();
        }
    });

    test('highlight-on-page paints unique source text and clears on close', () => {
        const iframe = mountHighlightHost(`
            <p id="target">Unique spoken sentence on the page.</p>
            <p id="other">A different paragraph.</p>`);
        const target = document.getElementById('target');
        const restoreRects = stubHighlightClientRects();
        try {
            postFromOverlayIframe(iframe, {
                action: 'KOKORO_HIGHLIGHT_ON_PAGE',
                text: 'Unique spoken sentence on the page.',
                blockText: 'Unique spoken sentence on the page.',
            });
            // jsdom lacks CSS Highlight API — expect rect-overlay fallback layer.
            const layer = document.getElementById('kokoro-spoken-highlight-layer');
            expect(layer).not.toBeNull();
            expect(target.innerHTML).toBe('Unique spoken sentence on the page.');

            postFromOverlayIframe(iframe, {
                action: 'KOKORO_HIGHLIGHT_ON_PAGE',
                text: 'The parcel weighed 5 kg.',
                blockText: 'The parcel weighed 5 kg.',
            });
            // Ambiguous / missing text must clear rather than guess.
            expect(document.getElementById('kokoro-spoken-highlight-layer')).toBeNull();

            postFromOverlayIframe(iframe, {
                action: 'KOKORO_HIGHLIGHT_ON_PAGE',
                text: 'Unique spoken sentence on the page.',
                blockText: 'Unique spoken sentence on the page.',
            });
            expect(document.getElementById('kokoro-spoken-highlight-layer')).not.toBeNull();
            postFromOverlayIframe(iframe, { action: 'KOKORO_CLEAR_PAGE_HIGHLIGHT' });
            expect(document.getElementById('kokoro-spoken-highlight-layer')).toBeNull();
        } finally {
            restoreRects();
        }
    });

    test('auto-scroll reuses its text index across sentences and refreshes after DOM changes', () => {
        document.body.innerHTML = `
            <div id="kokoro-overlay-container"><iframe id="kokoro-player-frame"></iframe></div>
            <article><p id="first">The first parcel weighed 5 kg.</p>
            <p id="second">The second parcel weighed 7 kg.</p></article>`;
        const frame = document.getElementById('kokoro-player-frame');
        frame.src = browser.runtime.getURL('overlay.html');
        const first = document.getElementById('first');
        const second = document.getElementById('second');
        first.scrollIntoView = jest.fn();
        second.scrollIntoView = jest.fn();
        first.getBoundingClientRect = jest.fn(() => ({ top: -100, bottom: -50 }));
        second.getBoundingClientRect = jest.fn(() => ({ top: -100, bottom: -50 }));

        const query = jest.spyOn(document, 'querySelectorAll');
        try {
            const scrollTo = (text) => postFromOverlayIframe(frame, {
                action: 'KOKORO_SCROLL_TO_BLOCK',
                text,
                blockText: text,
            });
            scrollTo('The first parcel weighed 5 kg.');
            const initialQueries = query.mock.calls.length;
            expect(initialQueries).toBeGreaterThan(0);
            scrollTo('The second parcel weighed 7 kg.');
            expect(query).toHaveBeenCalledTimes(initialQueries);
            expect(first.scrollIntoView).toHaveBeenCalledTimes(1);
            expect(second.scrollIntoView).toHaveBeenCalledTimes(1);

            // The extension's own player DOM changes must not trigger a
            // whole-page text index rebuild.
            const overlay = document.getElementById('kokoro-overlay-container');
            overlay.appendChild(document.createElement('span'));
            scrollTo('The first parcel weighed 5 kg.');
            expect(query).toHaveBeenCalledTimes(initialQueries);

            // Dynamic article text does invalidate the index, including
            // changes occurring immediately before the next scroll message.
            second.textContent = 'The second parcel weighed 8 kg.';
            scrollTo('The second parcel weighed 8 kg.');
            expect(query).toHaveBeenCalledTimes(initialQueries + 1);
            expect(second.scrollIntoView).toHaveBeenCalledTimes(2);
            scrollTo('The second parcel weighed 7 kg.');
            expect(second.scrollIntoView).toHaveBeenCalledTimes(2);
        } finally {
            query.mockRestore();
        }
    });

    test('drag move deltas preserve offset from nonzero top-right position', () => {
        const { posApi, container, iframe } = mountOverlayPlayerFixture();
        const defaultPos = posApi.defaultOverlayPosition({
            viewportWidth: 1000,
            width: posApi.OVERLAY_POPUP_WIDTH
        });
        expect(defaultPos.left).toBeGreaterThan(500);

        container.style.position = 'fixed';
        container.style.left = `${defaultPos.left}px`;
        container.style.top = `${defaultPos.top}px`;
        container.style.width = `${posApi.OVERLAY_POPUP_WIDTH}px`;
        container.style.height = `${posApi.OVERLAY_POPUP_HEIGHT}px`;

        const startLeft = defaultPos.left;
        const startTop = defaultPos.top;

        postFromOverlayIframe(iframe, { action: 'KOKORO_DRAG_START' });
        postFromOverlayIframe(iframe, { action: 'KOKORO_DRAG_MOVE', dx: -80, dy: 30 });

        expect(Number.parseFloat(container.style.left)).toBe(startLeft - 80);
        expect(Number.parseFloat(container.style.top)).toBe(startTop + 30);

        postFromOverlayIframe(iframe, { action: 'KOKORO_DRAG_END' });
        expect(browser.storage.local.set).toHaveBeenCalledWith({
            [posApi.getOverlayPositionStorageKey()]: {
                left: startLeft - 80,
                top: startTop + 30
            }
        });
    });

    test('collapsed host height fits retained chrome constant', () => {
        const { posApi, container, iframe } = mountOverlayPlayerFixture();
        container.style.left = '40px';
        container.style.top = '40px';

        postFromOverlayIframe(iframe, { action: 'KOKORO_SET_COLLAPSED', collapsed: true });

        expect(container.dataset.collapsed).toBe('1');
        expect(Number.parseFloat(container.style.height)).toBe(posApi.OVERLAY_COLLAPSED_HEIGHT);
        expect(posApi.OVERLAY_COLLAPSED_HEIGHT).toBeGreaterThanOrEqual(160);
    });

    test('full→floating collapse still applies geometry when storage.get rejects', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { posApi, container, iframe } = mountOverlayPlayerFixture({
            mode: 'full',
            style: 'width:100vw;height:100vh;left:0;top:0;background:rgba(0,0,0,0.7)'
        });

        browser.storage.local.get.mockRejectedValueOnce(new Error('storage unavailable'));

        postFromOverlayIframe(iframe, { action: 'KOKORO_SET_COLLAPSED', collapsed: true });

        await Promise.resolve();
        await Promise.resolve();

        expect(warnSpy).toHaveBeenCalledWith(
            'Kokoro: failed to read overlay position',
            expect.any(Error)
        );
        expect(container.dataset.mode).toBe('popup');
        expect(container.dataset.collapsed).toBe('1');
        expect(container.style.width).toBe(`${posApi.OVERLAY_POPUP_WIDTH}px`);
        expect(Number.parseFloat(container.style.height)).toBe(posApi.OVERLAY_COLLAPSED_HEIGHT);
        expect(container.style.width).not.toBe('100vw');
        expect(container.style.height).not.toBe('100vh');
        expect(iframe.contentWindow.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                action: 'KOKORO_OVERLAY_STATE',
                mode: 'popup',
                collapsed: true
            }),
            extensionOverlayOrigin()
        );

        warnSpy.mockRestore();
    });

    test('ignores overlay-control messages from window/wrong source; accepts iframe source', () => {
        const { posApi, container, iframe } = mountOverlayPlayerFixture({
            style: 'left:40px;top:40px;width:320px;height:500px;opacity:0.5'
        });

        // Host page / wrong source must not collapse or write storage
        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_SET_COLLAPSED', collapsed: true },
            source: window,
            origin: window.location.origin
        }));
        expect(container.dataset.collapsed).toBe('0');
        expect(browser.storage.local.set).not.toHaveBeenCalled();

        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_DRAG_START' },
            source: window,
            origin: window.location.origin
        }));
        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_DRAG_MOVE', dx: 10, dy: 10 },
            source: window,
            origin: window.location.origin
        }));
        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_DRAG_END' },
            source: window,
            origin: window.location.origin
        }));
        expect(Number.parseFloat(container.style.left)).toBe(40);
        expect(browser.storage.local.set).not.toHaveBeenCalled();

        window.dispatchEvent(new MessageEvent('message', {
            data: 'CLOSE_KOKORO_PLAYER',
            source: window,
            origin: window.location.origin
        }));
        expect(document.getElementById('kokoro-overlay-container')).not.toBeNull();

        window.dispatchEvent(new MessageEvent('message', {
            data: 'KOKORO_PLAYER_READY',
            source: window,
            origin: window.location.origin
        }));
        expect(container.style.opacity).toBe('0.5');

        // Trusted overlay iframe source + extension origin is accepted
        postFromOverlayIframe(iframe, { action: 'KOKORO_SET_COLLAPSED', collapsed: true });
        expect(container.dataset.collapsed).toBe('1');
        expect(Number.parseFloat(container.style.height)).toBe(posApi.OVERLAY_COLLAPSED_HEIGHT);
    });

    test('rejects forged messages after iframe src replaced with same-origin URL', () => {
        const { posApi, container, iframe } = mountOverlayPlayerFixture({
            style: 'left:40px;top:40px;width:320px;height:500px;opacity:0.5'
        });
        const pageOrigin = window.location.origin;
        const extensionOrigin = extensionOverlayOrigin();
        expect(pageOrigin).not.toBe(extensionOrigin);
        expect(extensionOrigin.startsWith('chrome-extension:')).toBe(true);

        // Page replaces/navigates the overlay iframe to a same-origin URL
        iframe.src = `${pageOrigin}/attacker.html`;
        // jsdom recreates contentWindow on src change — reattach the postMessage spy
        iframe.contentWindow.postMessage = jest.fn();

        postFromOverlayIframe(
            iframe,
            { action: 'KOKORO_SET_COLLAPSED', collapsed: true },
            pageOrigin
        );
        expect(container.dataset.collapsed).toBe('0');
        expect(browser.storage.local.set).not.toHaveBeenCalled();

        postFromOverlayIframe(iframe, { action: 'KOKORO_DRAG_START' }, pageOrigin);
        postFromOverlayIframe(iframe, { action: 'KOKORO_DRAG_MOVE', dx: 20, dy: 20 }, pageOrigin);
        postFromOverlayIframe(iframe, { action: 'KOKORO_DRAG_END' }, pageOrigin);
        expect(Number.parseFloat(container.style.left)).toBe(40);
        expect(browser.storage.local.set).not.toHaveBeenCalled();

        postFromOverlayIframe(iframe, 'CLOSE_KOKORO_PLAYER', pageOrigin);
        expect(document.getElementById('kokoro-overlay-container')).not.toBeNull();

        postFromOverlayIframe(iframe, 'KOKORO_PLAYER_READY', pageOrigin);
        expect(container.style.opacity).toBe('0.5');
        expect(iframe.contentWindow.postMessage).not.toHaveBeenCalled();

        // Trusted extension-origin path still accepted; host posts to fixed extension origin
        postFromOverlayIframe(iframe, { action: 'KOKORO_SET_COLLAPSED', collapsed: true });
        expect(container.dataset.collapsed).toBe('1');
        expect(Number.parseFloat(container.style.height)).toBe(posApi.OVERLAY_COLLAPSED_HEIGHT);
        expect(iframe.contentWindow.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                action: 'KOKORO_OVERLAY_STATE',
                collapsed: true
            }),
            extensionOrigin
        );
    });

    test('says which page this is, and opens a player for a session that comes back (#207)', async () => {
        jest.isolateModules(() => {
            delete window.kokoroContentInjected; // clearAllMocks dropped the first listener
            require('../content.js');
        });
        const hear = browser.runtime.onMessage.addListener.mock.calls.at(-1)[0];
        const answer = jest.fn();
        hear({ action: 'GET_PAGE' }, {}, answer);
        expect(answer).toHaveBeenCalledWith(
            { url: window.location.href, loadedAt: performance.timeOrigin });
        const show = async (ids) => {
            hear({ action: 'SHOW_PLAYER', mode: 'popup', ...ids }, {}, jest.fn());
            await new Promise(resolve => setTimeout(resolve));
            return document.querySelector('#kokoro-overlay-container iframe');
        };
        const address = 'chrome-extension://kokoro-test/overlay.html';
        const player = await show({ sessionId: 'abc' });
        expect(player.src).toBe(address + '?returnedSession=abc');
        const post = jest.spyOn(player.contentWindow, 'postMessage').mockImplementation(() => {});
        const reloads = () => post.mock.calls.map(([message]) => message)
            .filter(({ action }) => action === 'RELOAD_DATA').map(({ readingId }) => readingId);
        expect(await show({ sessionId: 'def' })).toBe(player); // it replaces no other player
        await show({ readingId: 'one' });
        await show({ readingId: 'two' });
        expect(reloads()).toEqual([]); // the player does not listen yet
        player.dispatchEvent(new Event('load'));
        expect(reloads()).toEqual(['two']);
        await show({ readingId: 'three' });
        expect(reloads()).toEqual(['two', 'three']);
        player.parentElement.remove();

        void show({ readingId: 'four' });
        const next = await show({ readingId: 'five' }); // while the first one is being created
        expect(next.src).toBe(address + '?reading=five');
        next.parentElement.remove();
    });
});
