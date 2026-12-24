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
        ({ parseArticle } = require('../content.js'));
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
            id: painted.startContainer.parentElement.closest('[id]').id,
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
});
