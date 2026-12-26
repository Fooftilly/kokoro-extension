/**
 * @jest-environment jsdom
 */
/** Article parsing, sentence splitting and page matching must agree on the text. */
import { Readability } from '@mozilla/readability';
import { processContent } from '../text-processor.js';

const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
const filler = '<p>This introduction gives the article enough text to be ' +
    'recognised as readable content, with commas, clauses, and detail.</p>';

describe('spoken article text is found again on the page', () => {
    let parseArticle;
    let selectionBlocks;
    let painted;
    let scrolled;

    beforeAll(() => {
        global.Readability = Readability;
        global.DOMPurify = window.DOMPurify = require('dompurify');
        global.browser = {
            runtime: {
                onMessage: { addListener: jest.fn() },
                getURL: path => 'chrome-extension://kokoro-test/' + path,
            },
            storage: { local: {
                get: jest.fn(async () => ({})), set: jest.fn(async () => {}),
            } },
        };
        require('../overlay-position.js');
        require('../floating-mic-position.js');
        require('../page-spoken-highlight.js');
        const api = globalThis.KokoroPageSpokenHighlight;
        api.applySpokenHighlight = jest.fn((doc, range) => { painted = range; });
        api.clearSpokenHighlight = jest.fn(() => { painted = null; });
        Element.prototype.scrollIntoView = function (options) {
            scrolled = { id: this.id, block: options.block };
        };
        ({ parseArticle, selectionBlocks } = require('../content.js'));
    });

    beforeEach(() => { // jsdom has no layout.
        Range.prototype.getBoundingClientRect = () => ({ top: 0, bottom: 0 });
    });

    function mount(html) {
        document.body.innerHTML =
            '<div id="kokoro-overlay-container"><iframe id="kokoro-player-frame"></iframe></div>' +
            '<article><h1>Title</h1>' + filler + html + filler + '</article>';
    }

    async function readSentences() {
        const { content } = await parseArticle(document);
        return { content, sentences: processContent(content, segmenter).sentences };
    }

    function send(action, sentence) {
        painted = null;
        scrolled = null;
        window.dispatchEvent(new MessageEvent('message', {
            data: { action, text: sentence.sourceText, blockText: sentence.sourceBlockText },
            origin: 'chrome-extension://kokoro-test',
            source: document.querySelector('iframe').contentWindow,
        }));
    }

    const highlight = sentence => {
        send('KOKORO_HIGHLIGHT_ON_PAGE', sentence);
        return painted && {
            id: painted.startContainer.parentElement.closest('[id]')?.id,
            text: painted.toString().replace(/\s+/g, ' '),
        };
    };

    test('highlights sentences in a paragraph with footnote references (#259)', async () => {
        mount(`
            <p id="target">The river floods every spring.<sup><a href="#fn1">1</a></sup>
                Farmers plant<sup><a href="#fn2">[2]</a></sup> after the water recedes.</p>
            <p id="copy">In the south nothing changes. The river floods every spring.</p>
            <ol><li id="fn1">See the regional survey.</li><li id="fn2">Mostly rice.</li></ol>`);
        const { sentences } = await readSentences();
        const target = sentences.filter(s => s.sourceBlockText.includes('Farmers plant'));
        expect(target.map(highlight)).toEqual([
            { id: 'target', text: 'The river floods every spring.' },
            { id: 'target', text: 'Farmers plant[2] after the water recedes.' },
        ]);
        const copy = sentences.filter(s => s.sourceBlockText.includes('In the south'));
        expect(highlight(copy[1])).toEqual({ id: 'copy', text: 'The river floods every spring.' });

        // A repeated sentence is not painted elsewhere once its paragraph is gone.
        document.getElementById('target').remove();
        expect(highlight(target[0])).toBeNull();
    });

    test('keeps numeric links that the article text still contains', async () => {
        mount('<p id="target">Section <a href="#missing">4</a> covers the pump. ' +
            'It is short.<sup><a href="#fn1">1</a></sup></p>' +
            '<ol><li id="fn1">Two pages.</li></ol>');
        const { sentences } = await readSentences();
        const target = sentences.filter(s => s.sourceBlockText.includes('covers the pump'));
        expect(target.map(highlight)).toEqual([
            { id: 'target', text: 'Section 4 covers the pump.' },
            { id: 'target', text: 'It is short.' },
        ]);
    });

    test('reads nested list items once and finds the parent item (#260)', async () => {
        mount(`<ul><li id="outer">Install the package with your manager first.<ul>
            <li id="inner">Then configure the endpoint.<ol><li id="deep">Use port 8880.</li></ol></li>
            </ul></li><li id="next">Finally restart the service.</li></ul>`);
        const { content, sentences } = await readSentences();
        const items = content.filter(block => block.type === 'list-item');
        expect(items.map(({ content, depth, listType }) => [content, depth, listType])).toEqual([
            ['Install the package with your manager first.', 0, 'ul'],
            ['Then configure the endpoint.', 1, 'ul'],
            ['Use port 8880.', 2, 'ol'],
            ['Finally restart the service.', 0, 'ul'],
        ]);
        expect(items[0].html).not.toContain('configure');

        const spoken = sentences.filter(s =>
            items.some(item => item.content === s.sourceBlockText));
        expect(spoken.map(s => highlight(s)?.id)).toEqual(['outer', 'inner', 'deep', 'next']);
    });

    test('text after a nested list is read after it', async () => {
        mount('<ul><li id="outer">Prepare the tools.<ul><li id="inner">Run the command.</li></ul>' +
            'Check the <b>result</b>.</li></ul>');
        const { content, sentences } = await readSentences();
        const items = content.filter(block => block.type === 'list-item');
        expect(items.map(({ content, depth }) => [content, depth])).toEqual([
            ['Prepare the tools.', 0], ['Run the command.', 1], ['Check the result.', 0],
        ]);
        const spoken = sentences.filter(s => items.some(item => item.content === s.sourceBlockText));
        expect(spoken.map(highlight)).toEqual([
            { id: 'outer', text: 'Prepare the tools.' },
            { id: 'inner', text: 'Run the command.' },
            { id: 'outer', text: 'Check the result.' },
        ]);

        // Text after a list taller than the screen is scrolled to by its own place.
        window.innerHeight = 1000;
        window.scrollBy = jest.fn();
        Range.prototype.getBoundingClientRect = function () {
            return this.toString().startsWith('Check')
                ? { top: 1550, bottom: 1570 } : { top: 400, bottom: 420 };
        };
        const outer = document.getElementById('outer');
        try {
            outer.getBoundingClientRect = () => ({ top: 400, bottom: 1570 });
            send('KOKORO_SCROLL_TO_BLOCK', spoken[0]);
            expect(window.scrollBy).not.toHaveBeenCalled();
            send('KOKORO_SCROLL_TO_BLOCK', spoken[2]);
            expect(window.scrollBy).toHaveBeenCalledWith({ top: 1050, behavior: 'smooth' });
            expect(scrolled).toBeNull();
            outer.getBoundingClientRect = () => ({ top: 1200, bottom: 1570 });
            send('KOKORO_SCROLL_TO_BLOCK', spoken[2]);
            expect(scrolled).toEqual({ id: 'outer', block: 'center' });
        } finally {
            delete Range.prototype.getBoundingClientRect;
        }
    });

    test('finds a selection with its references after the article was read', async () => {
        mount('<p id="target">The river floods every spring.<sup><a href="#fn1">1</a></sup> ' +
            'Farmers plant after the water recedes.</p>' +
            '<p>The river floods every spring. Farmers plant after the water recedes. Twice.</p>' +
            '<ol><li id="fn1">See the regional survey.</li></ol>');
        const block = 'The river floods every spring.1 Farmers plant after the water recedes.';
        const selection = { sourceText: 'Farmers plant after the water recedes.', sourceBlockText: block };
        const found = { id: 'target', text: 'Farmers plant after the water recedes.' };
        globalThis.kokoroFootnoteIds = null;
        expect(highlight(selection)).toEqual(found);
        await readSentences();
        expect(highlight(selection)).toEqual(found);
        send('KOKORO_SCROLL_TO_BLOCK', selection);
        expect(scrolled).toEqual({ id: 'target', block: 'center' });
        // The article form is ambiguous here, so its reference must not decide.
        expect(highlight({ ...selection, sourceBlockText: block.replace('1', '') })).toBeNull();
    });

    test.each([
        ['around everything', '<div>Alpha one.<ul><li>Bravo two.</li></ul>Charlie three.</div>'],
        ['around the list', '<span>Alpha one.</span><div><ul><li>Bravo two.</li></ul></div>' +
            '<span>Charlie three.</span>'],
    ])('keeps the order of a list item with a wrapper %s', async (_name, html) => {
        mount('<ul><li id="outer">' + html + '</li></ul>');
        const { content, sentences } = await readSentences();
        const items = content.filter(b => b.type === 'list-item').map(b => b.content);
        expect(items).toEqual(['Alpha one.', 'Bravo two.', 'Charlie three.']);
        const spoken = sentences.filter(s => items.includes(s.sourceBlockText));
        expect(spoken.map(s => highlight(s)?.text)).toEqual(items);
    });

    test('reads and finds words around a line break as separate words', async () => {
        mount('<p id="target">Roses are red,<br>violets are blue. A second' +
            '<br/>sentence.<sup><a href="#fn1">1</a></sup></p>' +
            '<ul><li id="item">One line<br>and another.</li></ul>' +
            '<ol><li id="fn1">A note.</li></ol>');
        const { sentences } = await readSentences();
        const found = text => sentences.find(s => s.sourceText.startsWith(text));
        expect(found('Roses').text).toBe('Roses are red, violets are blue.');
        expect(highlight(found('Roses')))
            .toEqual({ id: 'target', text: 'Roses are red,violets are blue.' });
        expect(highlight(found('A second'))).toEqual({ id: 'target', text: 'A secondsentence.' });
        expect(found('One line').text).toBe('One line and another.');
        expect(highlight(found('One line'))).toEqual({ id: 'item', text: 'One lineand another.' });
        // A selection has a line feed for the line break.
        const selection = { sourceText: 'Roses are red, violets are blue.',
            sourceBlockText: 'Roses are red, violets are blue.' };
        expect(highlight(selection)?.id).toBe('target');
    });

    test('keeps an image between the text of an item and its sub-list', async () => {
        mount('<ul><li>Open the settings menu.<br><img src="https://example.com/shot.png">' +
            '<ul><li>Choose the network tab.</li></ul></li></ul>');
        const { renderData } = processContent((await parseArticle(document)).content, segmenter);
        expect(JSON.stringify(renderData)).toContain('shot.png');
    });

    test.each([
        ['paragraphs', '<ul><li id="a"><p>Alpha one.</p><p>Bravo two.</p></li><li id="b">Charlie three.</li></ul>',
            ['Alpha one.', 'Bravo two.', 'Charlie three.']],
        ['a heading and a paragraph', '<ol><li id="a"><h3>Alpha one</h3><p>Bravo two.</p></li></ol>',
            ['Alpha one', 'Bravo two.']],
        ['paragraphs around a list', '<ol><li id="a"><p>Alpha one.</p><p>Bravo two.</p>' +
            '<ul><li id="b">Charlie three.</li></ul><p>Delta four.</p></li></ol>',
        ['Alpha one.', 'Bravo two.', 'Charlie three.', 'Delta four.']],
        ['a wrapper', '<ul><li id="a"><div><p>Alpha one.</p><p>Bravo two.</p></div></li></ul>',
            ['Alpha one.', 'Bravo two.']],
        ['one paragraph', '<ul><li id="a"><p>Alpha one. Bravo two.</p></li></ul>', ['Alpha one. Bravo two.']],
    ])('reads and finds each part of a list item with %s (#343)', async (_name, html, expected) => {
        mount(html);
        const { content, sentences } = await readSentences();
        const items = content.filter(b => b.type === 'list-item');
        expect(items.map(b => b.content)).toEqual(expected);
        expect(new Set(items.map(b => b.listType)).has(html.slice(1, 3))).toBe(true);
        const spoken = sentences.filter(s => expected.includes(s.sourceBlockText));
        expect(spoken.map(s => highlight(s)?.text)).toEqual(expected);
    });

    const words = 'has enough words, commas, and clauses, to be kept in the article by Readability.';
    test.each([
        ['a definition list', `<dl><dt>Term one</dt><dd>Alpha ${words}</dd><dt>Term two</dt><dd><p>Bravo ${words}</p></dd></dl>`,
            ['Term one', `Alpha ${words}`, 'Term two', `Bravo ${words}`]],
        ['a bare quotation', `<blockquote>Alpha <i>quote</i> ${words}</blockquote>`, [`Alpha quote ${words}`]],
        ['a quotation with a source', `<blockquote><p>Alpha ${words}</p>Bravo the author</blockquote>`,
            [`Alpha ${words}`, 'Bravo the author']],
        ['details', `<details><summary>Alpha question?</summary>Bravo ${words}<ul><li>Charlie item.</li></ul>Delta end.</details>`,
            ['Alpha question?', `Bravo ${words}`, 'Charlie item.', 'Delta end.']],
        ['a section', `<section>Alpha ${words}</section>`, [`Alpha ${words}`]],
        ['an address', `<address>Alpha ${words}</address>`, [`Alpha ${words}`]],
        ['centered text', `<center>Alpha ${words}</center>`, [`Alpha ${words}`]],
    ])('reads and finds the text of %s once and in order (#372)', async (_name, html, expected) => {
        mount(html);
        const { content, sentences } = await readSentences();
        const start = content.findIndex(b => b.content === expected[0]);
        expect(content.slice(start, start + expected.length).map(b => b.content)).toEqual(expected);
        expect(content.filter(b => expected.includes(b.content))).toHaveLength(expected.length);
        expect(content.some(b => b.isQuote)).toBe(html.startsWith('<blockquote'));
        const spoken = sentences.filter(s => expected.includes(s.sourceBlockText));
        expect(spoken.map(s => highlight(s)?.text)).toEqual(expected);
    });

    test.each([
        ['details', `<details><summary>Question one?</summary>Alpha ${words}</details>`],
        ['a definition list', `Alpha ${words}<dl><dt>Term</dt><dd>Definition</dd></dl>`],
        ['an address', `Office one: <address>Alpha ${words}</address>`],
    ])('a list item with %s is found as a whole (#372)', async (_name, html) => {
        mount(`<ul><li>${html}</li><li>Another item ${words}</li></ul>`);
        const { sentences } = await readSentences();
        const spoken = sentences.filter(s => s.sourceBlockText.includes('Alpha'));
        expect(spoken.length).toBeGreaterThan(0);
        expect(spoken.map(s => highlight(s)?.text)).toEqual(spoken.map(s => s.sourceText));
    });

    test('code, tables and figures in a list item are blocks of their own (#404)', async () => {
        mount(`<ol start="3"><li><p>Install the program with this:</p><pre><code>npm install
  --save kokoro</code></pre><p>Then wait until it ends.</p></li><li>Open this file:<pre>setup.txt</pre>and <code>save</code> it.</li>
            <li>These sizes are possible.<table><tr><th>Name</th><th>Size</th></tr><tr><td>Small</td><td>17</td></tr></table></li>
            <li><h3>Clean up</h3>Remove the old files now.</li>
            <li value="9"><figure><img src="https://example.com/a.png"><figcaption>A drawing</figcaption></figure>Look at it.
                <ul><li>Nested item<pre>nested code</pre>with an end.</li></ul></li><li>The end of it.</li></ol>`);
        const { content, sentences } = await readSentences();
        const start = content.findIndex(b => b.content.startsWith('Install'));
        const blocks = content.slice(start, start + 17);
        expect(blocks.map(b => [b.type, b.content, b.number, b.isContinued])).toEqual([
            ['list-item', 'Install the program with this:', 3, undefined],
            ['code', 'npm install\n  --save kokoro', undefined, undefined],
            ['list-item', 'Then wait until it ends.', undefined, true],
            ['list-item', 'Open this file:', 4, undefined],
            ['code', 'setup.txt', undefined, undefined],
            ['list-item', 'and save it.', undefined, true],
            ['list-item', 'These sizes are possible.', 5, undefined],
            ['html', 'Table', undefined, undefined],
            ['list-item', 'Clean up', 6, undefined],
            ['list-item', 'Remove the old files now.', undefined, true],
            ['html', 'Figure', undefined, undefined],
            ['list-item', 'Look at it.', 9, undefined],
            ['list-item', 'Nested item', undefined, undefined],
            ['code', 'nested code', undefined, undefined],
            ['list-item', 'with an end.', undefined, true],
            ['list-item', 'The end of it.', 10, undefined],
            ['text', content.at(-1).content, undefined, undefined],
        ]);
        expect(blocks.filter(b => b.type === 'html').map(b => b.html)).toEqual([
            expect.stringContaining('<td>17</td>'), expect.stringContaining('a.png')]);
        const items = blocks.filter(b => b.type === 'list-item').map(b => b.content);
        const spoken = sentences.filter(s => items.includes(s.sourceBlockText));
        expect(spoken.map(s => highlight(s)?.text)).toEqual(items);
    });

    test.each([
        ['a quotation', 'Alpha one.<blockquote>Bravo two.</blockquote>', ['Alpha one.', 'Bravo two.']],
        ['details', '<details><summary>Alpha one?</summary>Bravo two.</details>', ['Alpha one?', 'Bravo two.']],
        ['a definition list', '<dl><dt>Alpha</dt><dd>Bravo two.</dd></dl>', ['Alpha', 'Bravo two.']],
        ['text after a paragraph', '<p>Alpha one.</p>Bravo <b>two</b>.', ['Alpha one.', 'Bravo two.']],
    ])('no words are joined in a list item with %s (#404)', async (_name, html, expected) => {
        mount(`<ul><li>${html}</li></ul>`);
        const { content, sentences } = await readSentences();
        expect(content.filter(b => b.type === 'list-item').map(b => b.content)).toEqual(expected);
        const spoken = sentences.filter(s => expected.includes(s.sourceBlockText));
        expect(spoken.map(s => highlight(s)?.text)).toEqual(expected);
    });

    test('images of a list item keep their place (#404)', async () => {
        const image = name => `<img src="https://example.com/${name}.png">`;
        mount(`<ul><li><p>Alpha one.</p>${image('a')}<p>Bravo two.</p>${image('b')}<pre>code</pre>${image('c')}</li></ul>`);
        const { content } = await readSentences();
        const start = content.findIndex(b => b.content === 'Alpha one.');
        expect(content.slice(start, start + 4).map(b => [b.type, (b.html || b.src).match(/\w+(?=\.png)/)?.[0]])).toEqual([
            ['list-item', 'a'], ['list-item', 'b'], ['code', undefined], ['image', 'c']]);
    });

    test('text that Readability removes and controls stay out (#372)', async () => {
        mount(`<dl><dt>Alpha term</dt><dd>Bravo ${words}<button>Copy it</button></dd></dl>
            <div style="display:none">Hidden ${words}</div><nav><a href="/x">Menu</a> of the page</nav>`);
        const text = (await readSentences()).content.map(b => b.content).join(' ');
        expect(text).toContain('Alpha term Bravo');
        expect(text).not.toMatch(/Copy it|Hidden|Menu/);
    });

    describe('parts of a paragraph that are not spoken (#399)', () => {
        const sheet = '<style>.away { display: none; } .unseen { visibility: hidden; }</style>';
        const formula = '<span class="mwe-math-element"><span style="display: none;"><math><mi>x</mi>' +
            '<annotation>{\\displaystyle x}</annotation></math></span><img src="https://example.com/x.svg" ' +
            'class="mwe-math-fallback-image-inline" aria-hidden="true" alt="x"></span>';
        const first = `Alpha ${words}`;
        const paragraph = part => `<p id="target">${first} Bravo ${part} is second. Charlie is third.</p>`;
        const findAll = spoken => spoken.map(s => {
            const found = highlight(s);
            send('KOKORO_SCROLL_TO_BLOCK', s);
            return [found?.id, scrolled?.id];
        });
        /** The player gets the text of a selection as one block. */
        const select = (...texts) => texts.map(sourceText => ({ sourceText, sourceBlockText: texts.join(' ') }));
        const allFound = Array(3).fill(['target', 'target']);

        test.each([
            // name, part, what an article speaks for it, what a selection does
            ['a formula of Wikipedia', formula, '', ''],
            ['a style element', '<style>.x { color: red; }</style>', '', ''],
            ['a script', '<script>var y = 1;</script>', '', ''],
            ['a noscript', '<noscript>No script</noscript>', '', ''],
            ['an inline style', '<span style="display:none">secret</span>', '', ''],
            ['a hidden attribute', '<span hidden>secret</span>', '', ''],
            ['a button', '<button>Copy</button>', '', 'Copy '],
            ['aria-hidden text', '<i aria-hidden="true">shown</i>', '', 'shown '],
            ['text that a stylesheet hides', '<span class="away">print</span>', 'print ', ''],
            ['text that a stylesheet makes invisible', '<span class="unseen">print</span>', 'print ', ''],
        ])('%s', async (_name, part, inArticle, inSelection) => {
            mount(sheet + paragraph(part));
            const { sentences } = await readSentences();
            const spoken = sentences.filter(s => s.sourceBlockText.startsWith('Alpha'));
            expect(spoken.map(s => s.sourceText.replace(/\s+/g, ' ')))
                .toEqual([first, `Bravo ${inArticle}is second.`, 'Charlie is third.']);
            expect(findAll(spoken)).toEqual(allFound);
            expect(findAll(select(first, `Bravo ${inSelection}is second.`, 'Charlie is third.'))).toEqual(allFound);
        });

        test('a copy without a box of its own can be seen', () => {
            // jsdom does not have this function of the browsers.
            Element.prototype.checkVisibility = function () {
                for (let el = this; el; el = el.parentElement) {
                    if (getComputedStyle(el).display === 'none') return false;
                }
                return getComputedStyle(this).display !== 'contents';
            };
            const copy = paragraph('').replace('id="target"', 'id="copy" style="display:contents"');
            const spoken = select(first);
            try {
                mount(`${copy}${paragraph('')}`);
                expect(findAll(spoken)).toEqual([[undefined, undefined]]);
                mount(`${sheet}<div class="away">${copy}</div>${paragraph('')}`);
                expect(findAll(spoken)).toEqual([['target', 'target']]);
            } finally {
                delete Element.prototype.checkVisibility;
            }
        });

        test('a copy that is visible inside a hidden paragraph can be seen', () => {
            const copy = `<p id="copy" class="unseen"><span style="visibility:visible">${first} Bravo  is second.</span></p>`;
            mount(sheet + copy + paragraph(''));
            expect(findAll(select(first))).toEqual([[undefined, undefined]]);
            document.querySelector('#copy span').removeAttribute('style');
            expect(findAll(select(first))).toEqual([['target', 'target']]);
        });

        test('text that another window width shows', () => {
            const at = width => `<style id="width">.${width} { display: none; }</style>`;
            mount(at('wide') + paragraph('<span class="wide">long</span><span class="narrow">short</span>'));
            expect(findAll(select('Bravo short is second.'))).toEqual([['target', 'target']]);
            // A media query changes styles without a change to the document.
            document.getElementById('width').sheet.cssRules[0].selectorText = '.narrow';
            window.dispatchEvent(new Event('resize'));
            expect(findAll(select('Bravo long is second.'))).toEqual([['target', 'target']]);
        });

        test('text of a details element that is opened later', () => {
            mount(`<ul><li id="target">Alpha <button>Copy</button><details><summary>More</summary>${words}</details></li></ul>`);
            const [item, summary, opened] = ['Alpha Copy', 'More', words].map(text => select(text)[0]);
            expect(findAll([item, summary])).toEqual([['target', 'target'], ['target', 'target']]);
            document.querySelector('details').open = true;
            expect(findAll([item, summary, opened])).toEqual(Array(3).fill(['target', 'target']));
        });

        test('the title of a picture is spoken in an article', async () => {
            mount(paragraph('<svg><title>arrow</title></svg>'));
            const { sentences } = await readSentences();
            const spoken = sentences.filter(s => s.sourceBlockText.startsWith('Alpha'));
            expect(findAll(spoken)).toEqual(allFound);
        });

        test('hidden parts beside the blocks of a container', async () => {
            mount(`<div id="target">Alpha ${words} <div style="display:none"><p>secret</p></div>Bravo is second.<p>Other.</p></div>`);
            const { sentences } = await readSentences();
            expect(sentences.map(s => s.sourceText)).toContain('Bravo is second.');
            expect(select(first, 'Bravo is second.').map(s => highlight(s)?.id)).toEqual(['target', 'target']);
        });

        test.each([
            ['inline style', 'style="display:none"'], ['stylesheet', 'class="away"'], ['hidden attribute', 'hidden'],
        ])('a copy hidden by %s is not the spoken one', async (_name, hidden) => {
            mount(`${sheet}<div ${hidden}>${paragraph('').replace('target', 'copy')}</div>${paragraph('')}`);
            const spoken = select(first, 'Bravo is second.', 'Charlie is third.');
            expect(findAll(spoken)).toEqual(allFound);
            // Two that can be seen are still not guessed.
            document.getElementById('copy').parentElement.outerHTML = document.getElementById('copy').outerHTML;
            expect(findAll(spoken)).toEqual(Array(3).fill([undefined, undefined]));
        });
    });

    describe('a selection (#398)', () => {
        const select = (startId, start, endId, end) => {
            const at = id => document.getElementById(id);
            window.getSelection().setBaseAndExtent(at(startId), start, at(endId), end ?? at(endId).childNodes.length);
            return selectionBlocks(window.getSelection());
        };
        const sentencesOf = blocks => processContent(blocks, segmenter).sentences;

        // jsdom has no styles for MathML.
        const { getComputedStyle } = window;
        beforeAll(() => {
            window.getComputedStyle = element => (element.namespaceURI.endsWith('MathML')
                ? { display: 'block', visibility: 'visible' } : getComputedStyle(element));
        });
        afterAll(() => { window.getComputedStyle = getComputedStyle; });

        test('has a block for each heading, paragraph and list item, and each sentence is found', () => {
            mount(`<h2 id="a">Overview of it</h2><p id="b">The company was founded in Berlin. It <b>grew</b> quickly.</p>
                <h3 id="c">Our products</h3><ul><li id="d">Red apples<ul><li id="e">Green pears</li></ul></li></ul>
                <blockquote><p id="f">All of these are sold today.</p></blockquote>
                <table><tr><td id="g">First cell</td><td id="h">Second cell</td></tr></table>`);
            const blocks = select('a', 0, 'h');
            expect(blocks.map(({ type, content, depth }) => [type, content, depth])).toEqual([
                ['h2', 'Overview of it', undefined],
                ['text', 'The company was founded in Berlin. It grew quickly.', undefined],
                ['h3', 'Our products', undefined],
                ['list-item', 'Red apples', 0], ['list-item', 'Green pears', 1],
                ['text', 'All of these are sold today.', undefined],
                ['text', 'First cell', undefined], ['text', 'Second cell', undefined],
            ]);
            expect(blocks.map(b => b.isQuote).indexOf(true)).toBe(5);
            expect(sentencesOf(blocks).map(s => highlight(s)?.id))
                .toEqual(['a', 'b', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
        });

        test('keeps a line of only symbols, for a pronunciation rule', () => {
            mount('<p id="a">Start</p><p> </p><p>→</p><p id="b">Finish</p>');
            const blocks = select('a', 0, 'b');
            expect(blocks.map(b => b.content)).toEqual(['Start', '→', 'Finish']);
            // Without a rule, it is not read.
            expect(sentencesOf(blocks).map(s => s.text)).toEqual(['Start', 'Finish']);
        });

        test.each([
            ['details in a list item',
                '<ul><li><details open><summary id="b">How do I install it?</summary><p id="c">Open the store.</p></details></li></ul>'],
            ['an aside', '<aside id="b">A note of it.<p id="c">The rest.</p></aside>'],
            ['an element of the page', '<my-note id="b">A note of it.<p id="c">The rest.</p></my-note>'],
            ['a header', '<header id="b">Our news.<h1 id="c">Big title</h1></header>'],
            ['one link', '<a id="b">Some news <h3 id="c">Our title</h3></a>'],
            ['a definition list in a table cell',
                '<table><tr><td><dl><dt id="b">A term</dt><dd id="c">What it is.</dd></dl></td></tr></table>'],
            ['a caption', '<table><caption id="b">All prices</caption><tr><td id="c">First cell</td></tr></table>'],
            ['an aside directly in the body', '<aside id="b">Only a note.</aside>', ['b']],
            ['text directly in the body', 'Only some text. <p id="c">The rest.</p>', ['body', 'c']],
        ])('is found in %s (#427)', (_name, html, expected = ['b', 'c']) => {
            document.body.innerHTML =
                `<div id="kokoro-overlay-container"><iframe></iframe></div>${html}`;
            document.body.id = 'body';
            window.getSelection().selectAllChildren(document.body);
            const sentences = sentencesOf(selectionBlocks(window.getSelection()));
            expect(sentences.map(s => highlight(s)?.id)).toEqual(expected);
            expect(sentences.map((s) => {
                send('KOKORO_SCROLL_TO_BLOCK', s);
                return scrolled !== null;
            })).toEqual(expected.map(() => true));
            document.body.removeAttribute('id');
        });

        test('has only the selected part of the first and last paragraph', () => {
            mount('<p id="a">One is here. Two is here.</p><p id="b">Three is here. Four is here.</p>');
            const text = id => document.getElementById(id).firstChild;
            window.getSelection().setBaseAndExtent(text('b'), 14, text('a'), 13); // backwards
            const blocks = selectionBlocks(window.getSelection());
            expect(blocks.map(b => b.content)).toEqual(['Two is here.', 'Three is here.']);
            expect(sentencesOf(blocks).map(s => highlight(s)?.id)).toEqual(['a', 'b']);
            window.getSelection().setBaseAndExtent(text('a'), 4, text('a'), 11);
            expect(selectionBlocks(window.getSelection()).map(b => b.content)).toEqual(['is here']);
        });

        test.each([
            ['a line break', 'One <br>two three.', ['One two three.']],
            ['a formula', 'One <math display="block"><mi>x</mi><mo>+</mo><mn>1</mn></math> three.', ['One x+1 three.']],
            ['a drop cap', '<span style="display:block;float:left">O</span>ne two three.', ['One two three.']],
            ['hidden text', 'One <span style="display:none">secret</span>two <style>.x{}</style>three.', ['One two three.']],
            ['signs of HTML', 'One &lt;b&gt; two &amp;amp; three.', ['One <b> two &amp; three.']],
            ['parts shown as blocks', '<span style="display:block">One</span><span style="display:block">two three.</span>',
                ['One', 'two three.']],
        ])('%s', (_name, html, expected) => {
            mount(`<p id="a">${html}</p>`);
            const blocks = select('a', 0, 'a');
            expect(blocks.map(b => b.content)).toEqual(expected);
            const sentences = sentencesOf(blocks);
            expect(sentences.map(s => s.sourceText)).toEqual(expected);
            expect(sentences.map(s => highlight(s)?.id)).toEqual(expected.map(() => 'a'));
        });

        test('a hard line break in preformatted text does not cut the sentence', () => {
            mount('<pre id="a">One two\nthree.</pre>');
            expect(select('a', 0, 'a').map(b => [b.type, b.content])).toEqual([['text', 'One two three.']]);
        });

        test('the background gets the blocks only for the text it asks for', () => {
            mount('<p id="a">One is here.</p><p id="b">Two is here.</p>');
            select('a', 0, 'b');
            const ask = text => {
                const sendResponse = jest.fn();
                const [listener] = browser.runtime.onMessage.addListener.mock.calls.at(-1);
                listener({ action: 'GET_SELECTION', text }, {}, sendResponse);
                return sendResponse.mock.calls[0][0].content.map(b => b.content);
            };
            expect(ask('One is here. Two is here.')).toEqual(['One is here.', 'Two is here.']);
            expect(ask('Words in a text field')).toEqual([]);
            expect(ask('One is')).toEqual([]);
            window.getSelection().removeAllRanges();
            expect(ask('One is here. Two is here.')).toEqual([]);
        });
    });

    describe('numeric links (#347)', () => {
        const long = 'This part has enough words, commas, and clauses to be kept as readable text. ';

        test('sections, figures and equations that a number links to stay', async () => {
            mount(`<section id="S1"><h2>1 Introduction</h2><p id="target">We describe this in Section
                <a href="#S2" class="ltx_ref">2</a>, Figure <a href="#F1">1</a>, equation (<a href="#E1">3</a>)
                and Section <a href="#H4">4</a>.<sup><a href="#fn1">1</a></sup></p></section>
                <section id="S2"><h2>2 Method</h2><p>${long.repeat(2)}</p>
                <div id="F1"><h6>Figure 1</h6><p>A drawing of the pump.</p></div>
                <div id="E1"><math><mi>x</mi></math> is the answer.</div></section>
                <h2 id="H4">4 Results</h2><p>${long.repeat(2)}</p>
                <ol><li id="fn1">See the regional survey.</li></ol>`);
            const { content, sentences } = await readSentences();
            const texts = content.map(b => b.content);
            expect(texts).toEqual(expect.arrayContaining(['1 Introduction', '2 Method', '4 Results',
                'We describe this in Section 2, Figure 1, equation (3) and Section 4.']));
            expect(texts.join(' ')).toContain('A drawing of the pump.');
            expect(texts.join(' ')).not.toContain('regional survey');
            expect([...globalThis.kokoroFootnoteIds]).toEqual(['fn1']);
            expect(highlight(sentences.find(s => s.text.startsWith('We describe')))?.id).toBe('target');
        });

        test.each([
            ['li', '<ol><li id="fn1">A short note.</li></ol>'],
            ['li with a formula', '<ol><li id="fn1">A <math><mi>short</mi></math> note.</li></ol>'],
            ['p', '<p id="fn1">A short note.</p>'],
            ['div', '<div id="fn1"><p>A short</p><p>note.</p></div>'],
        ])('a note in a %s leaves the text', async (_tag, note) => {
            mount(`<p id="target">It is short.<sup><a href="http://localhost/#fn1">1</a></sup></p>${note}`);
            const { content } = await readSentences();
            expect(content.map(b => b.content)).toContain('It is short.');
            expect(content.map(b => b.content).join(' ')).not.toContain('note.');
            expect(content.find(b => b.content === 'It is short.').html).toMatch(/data-content="A short ?note\."/);
        });

        test('text before the link and links to other pages are left alone', async () => {
            mount(`<p id="p5">Rule five is about noise.</p><p id="target">Rule <a href="#p5">5</a> and page
                <a href="https://example.com/other#p6">6</a>, or <a href="?page=2#p6">6</a> apply.</p><p id="p6">Rule six is about light.</p>`);
            const { content, sentences } = await readSentences();
            const texts = content.map(b => b.content);
            expect(texts).toEqual(expect.arrayContaining(
                ['Rule five is about noise.', 'Rule 5 and page 6, or 6 apply.', 'Rule six is about light.']));
            expect(highlight(sentences.find(s => s.text.startsWith('Rule 5')))?.id).toBe('target');
        });
    });
});
