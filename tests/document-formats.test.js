/** @jest-environment jsdom */
import { TextEncoder, TextDecoder } from 'util';

global.TextEncoder = TextEncoder;
global.TextDecoder = TextDecoder;

import {
    MAX_TEXT_DOCUMENT_BYTES,
    detectDocumentFormat,
    decodeTextDocument,
    parseTextDocument,
} from '../document-formats.js';

const asBuffer = bytes => Uint8Array.from(bytes).buffer;
const utf8 = text => new TextEncoder().encode(text).buffer;

describe('document formats accepted by reader (#13)', () => {
    test.each([
        ['book.epub', '', 'epub'],
        ['report.DOCX', '', 'docx'],
        ['paper.PDF', '', 'pdf'],
        ['no-extension', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
        ['no-extension', 'application/pdf', 'pdf'],
        ['notes.txt', '', 'text'],
        ['notes.text', '', 'text'],
        ['README.MD', '', 'markdown'],
        ['book.markdown', '', 'markdown'],
        ['index.html', '', 'html'],
        ['index.htm', '', 'html'],
        ['index.xhtml', '', 'html'],
        ['no-extension', 'text/plain', 'text'],
        ['no-extension', 'text/markdown', 'markdown'],
        ['no-extension', 'text/html', 'html'],
        ['no-extension', 'application/xhtml+xml', 'html'],
    ])('accepts %s %s as %s', (name, type, expected) => {
        expect(detectDocumentFormat({ name, type })).toBe(expected);
    });

    test('rejects legacy DOC and misleading unknown extensions explicitly', () => {
        expect(() => detectDocumentFormat({ name: 'archive.doc', type: '' }))
            .toThrow(/Unsupported format/);
        expect(() => detectDocumentFormat({ name: 'notes.rtf', type: '' }))
            .toThrow(/Unsupported format/);
    });
});

describe('strict text decoding', () => {
    test('reads BOM-free and BOM-marked UTF-8 without leaking BOM', () => {
        expect(decodeTextDocument(utf8('Hello — reader.'))).toBe('Hello — reader.');
        expect(decodeTextDocument(asBuffer([0xef, 0xbb, 0xbf, 72, 105]))).toBe('Hi');
    });

    test('reads UTF-16 LE and BE when a BOM is present', () => {
        expect(decodeTextDocument(asBuffer([0xff, 0xfe, 72, 0, 105, 0])))
            .toBe('Hi');
        expect(decodeTextDocument(asBuffer([0xfe, 0xff, 0, 72, 0, 105])))
            .toBe('Hi');
    });

    test('ignores one DOS end-of-file marker only at the end of the document', () => {
        expect(decodeTextDocument(utf8('A readable line.\x1a'))).toBe('A readable line.');
        expect(() => decodeTextDocument(utf8('A\x1aB'))).toThrow(/binary/);
        expect(() => decodeTextDocument(utf8('A\x1a\x1a'))).toThrow(/binary/);
        expect(() => decodeTextDocument(utf8('\x1a'))).toThrow(/no readable text/);
    });

    test('rejects invalid encodings, null bytes, empty text, and oversized files', () => {
        expect(() => decodeTextDocument(asBuffer([0xff, 0xff])))
            .toThrow(/Cannot decode/);
        expect(() => decodeTextDocument(asBuffer([65, 0, 66])))
            .toThrow(/binary/);
        expect(() => decodeTextDocument(utf8('  \n  ')))
            .toThrow(/no readable text/);
        expect(() => decodeTextDocument(new ArrayBuffer(MAX_TEXT_DOCUMENT_BYTES + 1)))
            .toThrow(/larger than 4 MiB/);
    });
});

describe('text and markup conversion is inert and speech-safe', () => {
    test.each([
        ['text', '\f'],
        ['text', '\v'],
        ['markdown', '\f'],
        ['markdown', '\v'],
    ])('opens %s with %j as a paragraph break', (format, separator) => {
        const text = decodeTextDocument(utf8(`First paragraph.${separator}Second paragraph.`));
        expect(parseTextDocument(format, text).map(block => block.content))
            .toEqual(['First paragraph.', 'Second paragraph.']);
    });

    test('plain text is divided into paragraphs and escapes markup', () => {
        const blocks = parseTextDocument('text', 'First <statement> & company.\n\nSecond paragraph.');
        expect(blocks).toHaveLength(2);
        expect(blocks[0]).toEqual(expect.objectContaining({
            type: 'text',
            content: 'First <statement> & company.',
            html: 'First &lt;statement&gt; &amp; company.',
        }));
    });

    const markdown = lines => parseTextDocument('markdown', lines.join('\n'))
        .map(({ type, content }) => `${type}: ${content}`);

    test.each([
        ['YAML', ['---', 'title: My page', 'author: Me', 'tags: [a, b]', '---']],
        ['YAML with lists, comments and longer values', ['---', '# Settings', 'title: "My: page"',
            'aliases:', '- one', '  - two', 'summary: >', '  Some text.', '', '  More text.',
            'last edited: 2024-05-01', 'tags: [', '  a', ']', 'draft:', '--- ']],
        ['YAML with dots at the end', ['---', 'title: My page', '...']],
        ['YAML with one key', ['---', 'title: My page', '---']],
        ['YAML with capitals', ['---', 'Title: My page', 'Author: Me', '---']],
        ['TOML with a longer text', ['+++', 'about = """', 'Some text.', '"""', '+++']],
        ['TOML', ['+++', 'title = "x"', 'tags = [', '"a",', ']', '', '[params]', 'b = 1', '+++']],
    ])('leaves out metadata at the top of a Markdown file: %s (#344)', (_name, metadata) => {
        expect(markdown([...metadata, '', '# Hello', '', 'Text.'])).toEqual(['h1: Hello', 'text: Text.']);
        expect(markdown([...metadata, 'Text.'])).toEqual(['text: Text.']);
    });

    test.each([
        ['a rule and text', ['---', '', 'Text.', '', '---', '', 'More.'], ['text: Text.', 'text: More.']],
        ['a rule and a line with a colon', ['---', '', 'Note: text.', '', '---', '', 'More.'],
            ['text: Note: text.', 'text: More.']],
        ['a heading between rules', ['---', 'My page', '---', 'Text.'], ['h2: My page', 'text: Text.']],
        ['a heading with a colon between rules', ['---', 'Chapter 1: The Beginning', '---', 'Text.'],
            ['h2: Chapter 1: The Beginning', 'text: Text.']],
        ['a heading of one word and a colon', ['---', 'Introduction: why', '', '---', 'Text.'],
            ['text: Introduction: why', 'text: Text.']],
        ['only such a heading', ['---', 'Part 2: The End', '---'], ['h2: Part 2: The End']],
        ['text after a line with a colon', ['---', 'Note: this is', 'ordinary text.', '', '---', 'Text.'],
            ['text: Note: this is ordinary text.', 'text: Text.']],
        ['metadata without an end', ['---', 'title: My page', '', 'Text.'],
            ['text: title: My page', 'text: Text.']],
        ['a web address', ['---', 'https://example.test/a', '---', 'Text.'],
            ['h2: https://example.test/a', 'text: Text.']],
        ['metadata further down', ['Text.', '', '---', 'title: My page', '---'],
            ['text: Text.', 'h2: title: My page']],
        ['plus signs without a value', ['+++', 'Text.', '+++'], ['text: +++ Text. +++']],
    ])('keeps %s in a Markdown file (#344)', (_name, lines, blocks) => {
        expect(markdown(lines)).toEqual(blocks);
    });

    test('Markdown headings, links and ordinary paragraphs become readable blocks', () => {
        const blocks = parseTextDocument('markdown',
            '# Chapter One\n\nA **bold** [link](https://example.test).\n\n- First item\n- Second item');
        expect(blocks.map(b => b.type)).toEqual(['h1', 'text', 'text', 'text']);
        expect(blocks.map(b => b.content)).toEqual([
            'Chapter One', 'A bold link.', 'First item', 'Second item',
        ]);
        expect(blocks[1]).toEqual({
            type: 'text', content: 'A bold link.',
            html: 'A bold link.', ids: [],
        });
    });

    const read = (format, text) => parseTextDocument(format, text)
        .map(({ type, content }) => [type, content]);

    test('Markdown headings keep a "#" that belongs to their text (#262)', () => {
        expect(read('markdown', '# Learn C#\n## Using F# ##\n### Title ##')).toEqual([
            ['h1', 'Learn C#'], ['h2', 'Using F#'], ['h3', 'Title'],
        ]);
    });

    test('Markdown separates list items and leaves out tags and link definitions (#283)', () => {
        expect(read('markdown', [
            'Title', '=====', '',
            '- Apples', '- Bananas', '  and plantains', '- Cherries', '',
            '<p align="center"><img src="logo.png" alt="Logo"></p>',
            'Line one<br>line two.', '',
            '[1]: https://example.com', '[docs]: <https://example.com/docs> "Docs"',
        ].join('\n'))).toEqual([
            ['h1', 'Title'], ['text', 'Apples'], ['text', 'Bananas and plantains'],
            ['text', 'Cherries'], ['text', 'Line one line two.'],
        ]);
    });

    test('Markdown separators, quotes and numbers in prose follow CommonMark', () => {
        expect(read('markdown', [
            'Part two', '---', 'Opening text.', '', '* * *', '',
            '> A quote', '---', '1. First', '2) Second', '',
            'The bridge opened in', '1986. It was rebuilt later.', '',
            '[Note]: read this first.',
        ].join('\n'))).toEqual([
            ['h2', 'Part two'], ['text', 'Opening text.'], ['text', 'A quote'],
            ['text', 'First'], ['text', 'Second'],
            ['text', 'The bridge opened in 1986. It was rebuilt later.'],
            ['text', '[Note]: read this first.'],
        ]);
    });

    test('Markdown keeps code and placeholders that look like tags', () => {
        expect(read('markdown', [
            'Use `<br>` and re<em>load</em> <name>.', '',
            'Use ``<p>`` here<!-- not `this` --> and a lone ` tick<br>too.', '',
            '```', '# not a heading', '- <p>raw</p>', '```',
        ].join('\n'))).toEqual([
            ['text', 'Use <br> and reload <name>.'],
            ['text', 'Use <p> here and a lone tick too.'],
            ['text', '# not a heading - <p>raw</p>'],
        ]);
    });

    test('Markdown backslash escapes stand for the characters themselves', () => {
        expect(read('markdown', [
            '\\# Not a heading', '',
            'A snake\\_case name, 2 \\* 3 and \\*no emphasis\\*.', '',
            '1\\. Not a list, \\[no link\\](x), \\<br> and a \\\\ backslash.', '',
            'Code keeps them: `\\*` and `\\[x\\]`.',
        ].join('\n'))).toEqual([
            ['text', '# Not a heading'],
            ['text', 'A snake_case name, 2 * 3 and *no emphasis*.'],
            ['text', '1. Not a list, [no link](x), <br> and a \\ backslash.'],
            ['text', 'Code keeps them: \\* and \\[x\\].'],
        ]);
        expect(parseTextDocument('markdown', 'Use \\<br> here.')[0].html).toBe('Use &lt;br&gt; here.');
        // Private-use characters of the file itself are left as they are.
        expect(read('markdown', 'An icon \uE001 and \\# here.')).toEqual([['text', 'An icon \uE001 and \\# here.']]);
    });

    test('an unclosed comment in Markdown hides nothing', () => {
        expect(read('markdown', '<!-- open <b>word</b>')).toEqual([['text', '<!-- open word']]);
        expect(parseTextDocument('markdown', '<!-- open')[0].html).toBe('&lt;!-- open');
    });

    test('plain text without blank lines has one paragraph per line (#278)', () => {
        expect(read('text', 'Chapter One\r\nIt was a dark night.\r\n' +
            'The second paragraph begins here.\r\nChapter Two\r\nAnother paragraph.\r\n'))
            .toEqual([
                ['text', 'Chapter One'], ['text', 'It was a dark night.'],
                ['text', 'The second paragraph begins here.'], ['text', 'Chapter Two'],
                ['text', 'Another paragraph.'],
            ]);
    });

    test('hard-wrapped plain text keeps its sentences together', () => {
        const wrapped = 'The road followed the river for several miles before\n' +
            'it turned towards the hills and the old mill.';
        const joined = wrapped.split('\n').join(' ');
        expect(read('text', wrapped)).toEqual([['text', joined]]);
        expect(read('text', 'Chapter One\n\n' + wrapped))
            .toEqual([['text', 'Chapter One'], ['text', joined]]);
    });

    test('long lines are paragraphs even if the file has a blank line (#278)', () => {
        const long = (name, end = '.') => name + ' paragraph' + ' goes on and on'.repeat(12) + end;
        expect(read('text', ['My Story', '', 'Chapter One', long('First'), long('Second', ''),
            long('Third')].join('\n')).map(([, content]) => content))
            .toEqual(['My Story', 'Chapter One', long('First'), long('Second', ''), long('Third')]);
        expect(read('text', [long('One', ''), long('Two', '')].join('\n'))).toHaveLength(2);
    });

    test.each([
        ['indented code', ['Text:', '', '    <div class="box">', '\t<p>Hello</p>', '    </div>', 'After <b>it</b>.'],
            ['Text:', '<div class="box"> <p>Hello</p> </div>', 'After it.']],
        ['indented code after a heading that ends a list', ['- Item', '# Title', '', '    <br>'],
            ['Item', 'Title', '<br>']],
        ['a longer fence', ['````md', '```', '<p>in</p>', '```', '````', '<p>out</p>'],
            ['``` <p>in</p> ```', 'out']],
        ['another fence character', ['~~~', '```', '<p>in</p>', '~~~ no end', '~~~', '<p>out</p>'],
            ['``` <p>in</p> ~~~ no end', 'out']],
        ['nested items and item paragraphs, which are not code',
            ['1. First', '', '    A <b>second</b> paragraph.', '', '    - Nested <i>item</i>', '',
                'Text.', '', '    <br>'],
            ['First', 'A second paragraph.', 'Nested item', 'Text.', '<br>']],
    ])('Markdown keeps the contents of %s', (_name, lines, expected) => {
        expect(read('markdown', lines.join('\n')).map(([, content]) => content)).toEqual(expected);
    });

    test.each([
        ['tag', ['<img', '  src="a.png"', '  alt="A > B"', '>', 'Text <a href="#">link</a', '> here.'],
            ['Text link here.']],
        ['comment', ['Before.', '<!--', 'Note', '----', '', '- item', '--> After <b>it</b>.', '',
            '<!-- open', '', '> Quote'], ['Before.', 'After it.', '<!-- open', 'Quote']],
        ['comment that is code', ['```', '<!--', '```', 'Text -->'], ['<!--', 'Text -->']],
    ])('Markdown leaves out a %s that spans lines', (_name, lines, expected) => {
        expect(read('markdown', lines.join('\n')).map(([, content]) => content)).toEqual(expected);
    });

    test('Markdown tags end after their quoted attributes', () => {
        expect(read('markdown', '<img alt="a > b" src=\'x\'> Press <samp>long<wbr>word</samp>, ' +
            '<ruby>a<rt>b</rt></ruby> <time datetime="x">now</time> and <name>.'))
            .toEqual([['text', 'Press longword, ab now and <name>.']]);
    });

    test('HTML extracts readable paragraphs without scripts, styles, external elements or raw markup', () => {
        const text = '<html><head><style>.foo{color:red}</style></head><body>' +
            '<h1>Title &amp; Friends</h1><p>Safe <b>text</b> <a href="https://bad">link</a>.</p>' +
            '<script>stealSecrets()</script><iframe src="https://bad"></iframe>' +
            '<p onclick="alert(1)">Another &lt;paragraph&gt;.</p></body></html>';
        const blocks = parseTextDocument('html', text);
        expect(blocks.map(b => b.content)).toEqual([
            'Title & Friends', 'Safe text link.', 'Another <paragraph>.',
        ]);
        expect(blocks.map(b => b.type)).toEqual(['h1', 'text', 'text']);
        expect(blocks[2]).toEqual({
            type: 'text', content: 'Another <paragraph>.',
            html: 'Another &lt;paragraph&gt;.', ids: [],
        });
        expect(blocks[1].html).toBe('Safe text link.');
    });

    test('nested HTML scripts and styles are discarded before text extraction', () => {
        const blocks = parseTextDocument('html',
            '<p>Hello<script>sendCredentials()</script> reader' +
            '<style>privateCSS()</style> again.</p>' +
            '<blockquote>Opening <iframe src="https://external.invalid">hidden fallback</iframe>end.</blockquote>');
        expect(blocks.map(b => b.content)).toEqual([
            'Hello reader again.', 'Opening end.',
        ]);
        expect(blocks.map(b => b.html)).toEqual([
            'Hello reader again.', 'Opening end.',
        ]);
    });

    test('line breaks and nested paragraphs keep word boundaries', () => {
        const blocks = parseTextDocument('html',
            '<p>First line<br>Second line</p>' +
            '<blockquote><p>First paragraph.</p><p>Second paragraph.</p></blockquote>');
        expect(blocks.map(b => b.content)).toEqual([
            'First line Second line', 'First paragraph. Second paragraph.',
        ]);
    });

    test('definition lists, details and table headers keep word boundaries', () => {
        const blocks = parseTextDocument('html',
            '<dl><dt>Apple</dt><dd>A red fruit.</dd><dt>Banana</dt><dd>A yellow fruit.</dd></dl>' +
            '<details><summary>Notes</summary>Read this first.</details>' +
            '<ul><li>Sizes<table><tr><th>Small</th><th>Large</th></tr></table></li></ul>');
        expect(blocks.map(b => b.content)).toEqual([
            'Apple A red fruit. Banana A yellow fruit.', 'Notes Read this first.', 'Sizes Small Large',
        ]);
        expect(blocks.every(b => b.html === b.content)).toBe(true);
    });

    test('code in a list item, quotation or figure can be skipped (#405)', () => {
        const blocks = parseTextDocument('html',
            '<ol><li><p>Install <b>it</b>:</p><pre><code>npm install</code></pre><p>Then wait.</p>' +
            '<ul><li>Short item</li><li>Run<div><pre>npm test</pre></div>now.</li></ul></li><li>Last <i>item</i></li></ol>' +
            '<blockquote>They wrote <pre>a = 1</pre> here.</blockquote>' +
            '<figure><pre>b = 2</pre><figcaption>The code</figcaption></figure>' +
            '<noscript><pre>no script</pre></noscript>');
        expect(blocks.map(b => [b.content, b.role])).toEqual([
            ['Install it:', undefined], ['npm install', 'code'], ['Then wait.', undefined],
            ['Short item', undefined], ['Run', undefined], ['npm test', 'code'], ['now.', undefined],
            ['Last item', undefined],
            ['They wrote', undefined], ['a = 1', 'code'], ['here.', undefined],
            ['b = 2', 'code'], ['The code', undefined],
        ]);
    });

    test('images and media inside a line add no space', () => {
        const blocks = parseTextDocument('html',
            '<p>Hello<img alt="smile">!</p>' +
            '<p>東京<img src="i.png">都</p>' +
            '<p>x<picture><source srcset="a.png"><img src="a.png"></picture>y</p>' +
            '<p>See<video>no video</video>.</p>');
        expect(blocks.map(b => b.content)).toEqual(['Hello!', '東京都', 'xy', 'Seeno video.']);
    });

    test('preserves inline word fragments and punctuation inside non-paragraph containers', () => {
        const blocks = parseTextDocument('html',
            '<div>Read<em>er</em>.</div>' +
            'Bare <strong>body</strong> text.' +
            '<section>Introduction <span>to</span> text.' +
            '<p>Separate paragraph.</p>Following <i>text</i>.</section>');
        expect(blocks.map(b => b.content)).toEqual([
            'Reader.', 'Bare body text.', 'Introduction to text.',
            'Separate paragraph.', 'Following text.',
        ]);
        expect(blocks.every(b => b.html === b.content)).toBe(true);
    });

    test('empty HTML body fails rather than sending a blank chapter', () => {
        expect(() => parseTextDocument('html',
            '<script>onlyScript()</script><style>body{display:none}</style>'))
            .toThrow(/no readable paragraphs/);
    });
});
