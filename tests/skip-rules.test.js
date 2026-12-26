/**
 * @jest-environment jsdom
 */
import { processContent } from '../text-processor.js';
import {
    SKIP_RULES, blankCitations, findSkippedBlocks, normalizeSkipRules, skipRoleForElement,
} from '../skip-rules.js';
import { parseTextDocument } from '../document-formats.js';
import { extractPdfPageBlocks } from '../pdf-reader.js';
import { flattenDocumentExportSentences } from '../audio-export.js';
import { toTextOnlyExportBlocks } from '../document-export-limits.js';

const ALL = Object.fromEntries(SKIP_RULES.map((rule) => [rule, true]));
const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
const text = (content, more) => ({ type: 'text', content, ...more });

beforeAll(() => {
    window.DOMPurify = require('dompurify')(window);
    window.transliterate = (value) => value;
});

const read = (blocks, skipRules = ALL) => processContent(blocks, segmenter, { skipRules });
const spoken = (blocks, skipRules) => read(blocks, skipRules).sentences.map((s) => s.text);
/** One sentence as spoken, next to an unrelated block. */
const say = (content, skipRules) => spoken([text(content), text('Another paragraph.')], skipRules)
    .slice(0, -1).join(' ');

describe('skip rules (#203)', () => {
    test('nothing is skipped unless it is turned on', () => {
        const blocks = [text('https://example.com/a'), text('A fact [3].'),
            { type: 'h2', content: 'References' }, text('Doe, J. A book.')];
        expect(normalizeSkipRules(undefined)).toEqual(
            { code: false, links: false, citations: false, references: false, navigation: false });
        const result = read(blocks, normalizeSkipRules({ links: 'yes' }));
        expect(result.skippedByRule).toEqual({});
        expect(result.sentences.map((s) => s.blockIndex)).toEqual([0, 1, 2, 3]);
    });

    describe('citations', () => {
        test.each([
            ['The effect is well known [3].', 'The effect is well known.'],
            ['The effect is known [1, 4–6] and strong.', 'The effect is known and strong.'],
            ['It grew in 2019 [3, 4] again.', 'It grew in 2019 again.'],
            ['It rained.[1][2] Then it stopped.', 'It rained. Then it stopped.'],
            ['Many agree (Smith et al., 2020).', 'Many agree.'],
            ['Many agree (see Smith & Jones, 2019a, p. 12; Doe, 2021).', 'Many agree.'],
        ])('leaves out %s', (source, expected) => {
            expect(say(source)).toBe(expected);
        });

        test.each([
            'As shown in [3], this works.',
            'The value lies in the range [1, 10] here.',
            'Read a[0] first and then x[12] again.',
            'He was born there (London, 1999).',
            'It was moved (May 2019) by the board.',
            'Take two tablets [not more] daily.',
            'Call matrix[2] = 5 there.',
            'The court explained this in paragraph [45] of the judgment.',
            'The duty under Rule [4] applies to sections [7], [8] too.',
            'Take the dose shown in Fig. [2] twice daily.',
            'A dose of 20 [10, 30] mg.',
            'It is 5 mg [2–4] or 20% [10-30] per day.',
            'The matrix M[1][2] is zero.',
            'Independent states (Trinidad and Tobago, 1962) followed.',
            'His novels (Pride and Prejudice, 1813) sold well.',
        ])('keeps %s', (source) => {
            expect(say(source)).toBe(say(source, {}));
        });

        test('a name and year counts as a citation in a text with a reference list', () => {
            const references = [{ type: 'h2', content: 'References' }, text('Smith, J. (2020).')];
            expect(spoken([text('Many agree (Smith, 2020).'), ...references], { citations: true })[0])
                .toBe('Many agree.');
            expect(say('Many agree (Smith, 2020).')).toMatch(/Smith/);
            expect(spoken([text('Many agree (Smith and Jones, 2020).'), ...references],
                { citations: true })[0]).toBe('Many agree.');
        });

        test('a linked note mark is not read, but an exponent is', () => {
            const html = 'A claim<sup><a href="#fn1">1</a></sup> about 10<sup>2</sup> trees.';
            const content = 'A claim1 about 102 trees.';
            const [sentence] = read([text(content, { html }), text('End.')]).sentences;
            expect(sentence.text).toMatch(/^A claim about .* trees\.$/);
            expect(sentence.text).not.toMatch(/about trees/);
            // Page highlighting still needs the original wording.
            expect(sentence.sourceText).toBe(content);
        });

        test('note marks of an EPUB are recognized in the export text', () => {
            const [entry] = toTextOnlyExportBlocks([text('A claim1 here.', {
                exportHtml: 'A claim<sup role="doc-noteref">1</sup> here.', role: 'footnote',
            })]);
            expect(entry.role).toBe('footnote');
            expect(spoken([{ ...entry, role: undefined }, text('End.')])[0]).toBe('A claim here.');
        });
    });

    test('a reference section ends at the next heading of its level', () => {
        const blocks = [
            { type: 'h1', content: 'Paper' }, text('Body text.'),
            { type: 'h2', content: '7. References' }, text('Doe, J. A book.'),
            { type: 'h3', content: 'Online' }, { type: 'list-item', content: 'A site.' },
            { type: 'h2', content: 'Appendix' }, text('More text.'),
        ];
        const result = read(blocks);
        expect(result.sentences.map((s) => s.blockIndex)).toEqual([0, 1, 6, 7]);
        expect(result.skippedByRule).toEqual({ references: 2 }); // without headings
        // Skipped text is still drawn, in its place.
        expect(result.renderData.map((block) => block.skipped === true))
            .toEqual([false, false, true, true, true, true, false, false]);
    });

    test('whole-document export skips the same passages, although it goes block by block', () => {
        const blocks = [text('Many agree (Smith, 2020).'), text('https://example.com/a'),
            { type: 'h2', content: 'References' }, text('Smith, J. (2020). A book.')];
        const exported = flattenDocumentExportSentences({
            chapters: [{ href: 'a', blocks }, { href: 'b', blocks: [text('The next chapter.')] }],
            segmenter,
            planChapter: (chapter) => findSkippedBlocks(chapter, ALL),
            processContent: (part, seg, plan) => processContent(part, seg, { skipRules: ALL, ...plan }),
        });
        expect(exported.map((sentence) => sentence.text)).toEqual(['Many agree.', 'The next chapter.']);
    });

    test('a heading that only mentions references is read', () => {
        const blocks = [{ type: 'h2', content: 'References to Homer' }, text('He is quoted.')];
        expect(read(blocks).skippedByRule).toEqual({});
    });

    test('only a passage made of links is skipped', () => {
        const blocks = [text('https://example.com/a?b=1'), text('www.example.com, https://b.org'),
            text('Visit https://example.com today.')];
        expect(read(blocks).sentences.map((s) => s.blockIndex)).toEqual([2]);
    });

    test('hostile text does not slow the rules down', () => {
        const blocks = ['www.'.repeat(20000) + ' <', '(' + 'Aaa Bbb, '.repeat(5000),
            '(' + 'Smith, 2020; '.repeat(5000), 'word [1'.repeat(5000), '(Aa '.repeat(5000)];
        const started = performance.now();
        for (const content of blocks) {
            findSkippedBlocks([text(content), text('End.')], ALL);
            blankCitations(content, document.createElement('p'), { hasReferences: true });
        }
        expect(performance.now() - started).toBeLessThan(2000);
    });

    test('a passage that was selected on its own is always read', () => {
        expect(spoken([text('https://example.com/')])).toHaveLength(1);
        // Also if it has several parts, such as a list of references on a webpage (#398).
        const selected = ['References', 'Smith wrote a book.', 'https://example.com/']
            .map((content, i) => text(content, { type: i ? 'text' : 'h2', isSelected: true }));
        expect(spoken(selected)).toHaveLength(3);
    });

    test('Markdown code is skipped, and code words in a sentence are not', () => {
        const blocks = parseTextDocument('markdown',
            'Run `npm test` now.\n\n```js\nlet a = 1;\n\nlet b = 2;\n```\n\n    indented code\n\nDone.');
        const result = read(blocks);
        expect(result.skippedByRule).toEqual({ code: 3 });
        expect(result.sentences.map((s) => s.blockIndex)).toEqual([0, 4]);
    });

    test('HTML navigation, code and notes are recognized, and nested lists are read', () => {
        const blocks = parseTextDocument('html', `
            <nav><ul><li><a href="/">Home</a></li></ul></nav>
            <p>Story.</p><ul><li>One<ul><li>Two</li></ul></li></ul><pre>x = 1</pre>
            <aside role="doc-footnote"><p>A note.</p></aside>`);
        const result = read(blocks);
        expect(result.skippedByRule).toEqual({ navigation: 1, code: 1, citations: 1 });
        expect(result.sentences.map((s) => s.sourceText).join(' ')).toMatch(/Story\..*One.*Two/);
    });

    test('code in a list item of an HTML file is skipped, and the text around it is read apart (#405)', () => {
        const html = '<ol><li><p>Install it with this:</p><pre>npm install</pre><p>Then wait until it ends.</p></li></ol>';
        const blocks = parseTextDocument('html', html);
        expect(spoken(blocks)).toEqual(['Install it with this:', 'Then wait until it ends.']);
        expect(spoken(blocks, {})).toEqual(['Install it with this:', 'npm install', 'Then wait until it ends.']);
    });

    test('note marks in an HTML file are not read, and its text stays escaped', () => {
        const mark = '<sup><a href="#f1">1</a></sup>';
        const blocks = parseTextDocument('html',
            `<p>A &lt;b&gt; note${mark}
                here.</p><div>Loose${mark} text.</div><p>10<sup>2</sup> trees.</p>`);
        expect(blocks.map(({ content }) => content))
            .toEqual(['A <b> note1 here.', 'Loose1 text.', '102 trees.']);
        expect(blocks[0].html).toMatch(/^A &lt;b&gt; note<sup /);
        expect(read(blocks).skippedByRule).toEqual({ citations: 2 });
        expect(read(blocks).sentences.map((s) => s.text).join(' ')).toMatch(/note here\. Loose text\./);
    });

    test('EPUB semantics are read from the element and those around it', () => {
        const doc = new DOMParser().parseFromString(
            '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
            '<body><section epub:type="endnotes"><p>Note</p></section><h1>Title</h1></body></html>',
            'application/xhtml+xml');
        expect(skipRoleForElement(doc.querySelector('p'))).toBe('footnote');
        expect(skipRoleForElement(doc.querySelector('h1'))).toBeNull();
    });

    test('a PDF page number is marked only at the edge of the page', async () => {
        const line = (str, y) => ({ str, transform: [12, 0, 0, 12, 72, y], width: 200, height: 12 });
        const items = [
            line('First paragraph of the page ends here.', 700),
            line('12', 600),
            line('Second paragraph of the page ends here.', 500),
            line('Page 3 of 10', 40),
        ];
        const page = { getTextContent: async () => ({ items }) };
        const blocks = await extractPdfPageBlocks({ numPages: 1, getPage: async () => page }, 1);
        expect(blocks.filter((block) => block.role).map((block) => block.content))
            .toEqual(['Page 3 of 10']);
    });
});
