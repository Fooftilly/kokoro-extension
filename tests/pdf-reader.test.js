/** @jest-environment node */
/**
 * #198 local text PDF extraction contracts (packaged PDF.js, no OCR).
 * PDF.js itself is ESM-only; open/extract paths are exercised with an
 * injectable getDocument/getPage fake so Jest stays CommonJS-friendly.
 */
import {
    MAX_PDF_DOCUMENT_BYTES,
    MAX_PDF_DOCUMENT_TEXT_CHARS,
    MAX_PDF_PAGES,
    MAX_PDF_PAGE_TEXT_CHARS,
    accountPdfPageChars,
    assertPdfHasExtractableText,
    blocksFromPdfTextContent,
    buildPdfPageToc,
    createPdfDocumentCharBudget,
    createPdfLoadingSession,
    destroyPdfSession,
    extractPdfPageBlocks,
    mapPdfJsOpenError,
    openPdfDocument,
    parsePdfPageHref,
    pdfPageHref,
    pdfStreamCancelReason,
} from '../pdf-reader.js';

describe('pdf page href helpers (#198)', () => {
    test('builds and parses page hrefs', () => {
        expect(pdfPageHref(1)).toBe('pdf:page:1');
        expect(parsePdfPageHref('pdf:page:12')).toBe(12);
        expect(parsePdfPageHref('document:0')).toBeNull();
        expect(() => pdfPageHref(0)).toThrow(/positive integer/);
    });

    test('buildPdfPageToc fails closed on empty or oversized page counts', () => {
        expect(buildPdfPageToc(2, 'Paper.pdf')).toEqual([
            { href: 'pdf:page:1', label: 'Paper.pdf · page 1' },
            { href: 'pdf:page:2', label: 'Paper.pdf · page 2' },
        ]);
        expect(() => buildPdfPageToc(0)).toThrow(/no pages/);
        expect(() => buildPdfPageToc(MAX_PDF_PAGES + 1)).toThrow(/too many pages/);
    });
});

describe('pdf.js error mapping', () => {
    test('maps password and corrupt failures to clear user errors', () => {
        expect(mapPdfJsOpenError({ name: 'PasswordException', message: 'Need password' })
            .message).toMatch(/password-protected/i);
        expect(mapPdfJsOpenError({ name: 'InvalidPDFException', message: 'Invalid PDF' })
            .message).toMatch(/not a valid PDF|corrupt/i);
    });
});

describe('text item ordering and paragraph grouping', () => {
    test('orders single-column items top-to-bottom and joins lines', () => {
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'Second', transform: [1, 0, 0, 1, 72, 680], width: 40 },
                { str: 'First', transform: [1, 0, 0, 1, 72, 720], width: 40 },
                { str: 'line.', transform: [1, 0, 0, 1, 120, 680], width: 30 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual(['First', 'Second line.']);
        expect(blocks[0].html).toBe('First');
    });

    test('uses left-then-right column order when every item is partitioned', () => {
        // Stagger column baselines so aligned label/value tables are not
        // mistaken for flowing prose columns.
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'L1', transform: [1, 0, 0, 1, 40, 700], width: 20 },
                { str: 'L2', transform: [1, 0, 0, 1, 40, 660], width: 20 },
                { str: 'L3', transform: [1, 0, 0, 1, 40, 620], width: 20 },
                { str: 'R1', transform: [1, 0, 0, 1, 320, 695], width: 20 },
                { str: 'R2', transform: [1, 0, 0, 1, 320, 655], width: 20 },
                { str: 'R3', transform: [1, 0, 0, 1, 320, 615], width: 20 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual([
            'L1', 'L2', 'L3', 'R1', 'R2', 'R3',
        ]);
    });

    test('keeps centered headings above a lossless two-column body', () => {
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'Centered heading', transform: [1, 0, 0, 1, 180, 740], width: 80 },
                { str: 'L1', transform: [1, 0, 0, 1, 40, 700], width: 20 },
                { str: 'L2', transform: [1, 0, 0, 1, 40, 660], width: 20 },
                { str: 'L3', transform: [1, 0, 0, 1, 40, 620], width: 20 },
                { str: 'R1', transform: [1, 0, 0, 1, 320, 695], width: 20 },
                { str: 'R2', transform: [1, 0, 0, 1, 320, 655], width: 20 },
                { str: 'R3', transform: [1, 0, 0, 1, 320, 615], width: 20 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual([
            'Centered heading', 'L1', 'L2', 'L3', 'R1', 'R2', 'R3',
        ]);
    });

    test('keeps a full-width footer below a lossless two-column body', () => {
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'L1', transform: [1, 0, 0, 1, 40, 700], width: 20 },
                { str: 'L2', transform: [1, 0, 0, 1, 40, 660], width: 20 },
                { str: 'L3', transform: [1, 0, 0, 1, 40, 620], width: 20 },
                { str: 'R1', transform: [1, 0, 0, 1, 320, 695], width: 20 },
                { str: 'R2', transform: [1, 0, 0, 1, 320, 655], width: 20 },
                { str: 'R3', transform: [1, 0, 0, 1, 320, 615], width: 20 },
                // Same left edge as L*, but wide enough to cross the mid gutter.
                { str: 'Footer across', transform: [1, 0, 0, 1, 40, 580], width: 360 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual([
            'L1', 'L2', 'L3', 'R1', 'R2', 'R3', 'Footer across',
        ]);
    });

    test('does not let a left-edge title skew the column gutter into the body', () => {
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'Wide title', transform: [1, 0, 0, 1, 0, 760], width: 20 },
                { str: 'L1', transform: [1, 0, 0, 1, 100, 700], width: 20 },
                { str: 'L2', transform: [1, 0, 0, 1, 100, 660], width: 20 },
                { str: 'L3', transform: [1, 0, 0, 1, 100, 620], width: 20 },
                { str: 'R1', transform: [1, 0, 0, 1, 280, 695], width: 20 },
                { str: 'R2', transform: [1, 0, 0, 1, 280, 655], width: 20 },
                { str: 'R3', transform: [1, 0, 0, 1, 280, 615], width: 20 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual([
            'Wide title', 'L1', 'L2', 'L3', 'R1', 'R2', 'R3',
        ]);
    });

    test('keeps label/value form rows in reading order instead of column lists', () => {
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'Name:', transform: [1, 0, 0, 1, 40, 720], width: 30 },
                { str: 'Alice', transform: [1, 0, 0, 1, 280, 720], width: 30 },
                { str: 'Amount:', transform: [1, 0, 0, 1, 40, 700], width: 40 },
                { str: '100 euros', transform: [1, 0, 0, 1, 280, 700], width: 50 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual([
            'Name: Alice', 'Amount: 100 euros',
        ]);
    });

    test('keeps large aligned-pair forms row-major without nested match scans', () => {
        // 20k short paired cells (10k baselines) stay within page caps and must
        // remain row-major. Line spacing >16 so each pair is its own block.
        const items = [];
        for (let i = 0; i < 10_000; i++) {
            const y = 60000 - i * 20;
            items.push(
                { str: 'L', transform: [1, 0, 0, 1, 40, y], width: 5 },
                { str: 'R', transform: [1, 0, 0, 1, 280, y], width: 5 },
            );
        }
        const blocks = blocksFromPdfTextContent({ items });
        expect(blocks).toHaveLength(10_000);
        expect(blocks[0].content).toBe('L R');
        expect(blocks[1].content).toBe('L R');
        expect(blocks[9999].content).toBe('L R');
        const fs = require('fs');
        const path = require('path');
        const source = fs.readFileSync(path.join(__dirname, '..', 'pdf-reader.js'), 'utf8');
        const fn = source.slice(
            source.indexOf('function hasRows'),
            source.indexOf('function orderPdfTextItems'));
        expect(fn).toMatch(/j \+= 1/);
        expect(fn).not.toMatch(/findIndex/);
    });

    test('orders wide left-column lines before the right column', () => {
        // Left lines occupy x=40–240; right starts at 320 — gutter must sit in
        // the clear gap, not at the midpoint of the start xs (which lands
        // inside the left column and forces a row-major fallback).
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'Left wide one', transform: [1, 0, 0, 1, 40, 700], width: 200 },
                { str: 'Left wide two', transform: [1, 0, 0, 1, 40, 660], width: 200 },
                { str: 'Left wide three', transform: [1, 0, 0, 1, 40, 620], width: 200 },
                { str: 'Right one', transform: [1, 0, 0, 1, 320, 695], width: 40 },
                { str: 'Right two', transform: [1, 0, 0, 1, 320, 655], width: 40 },
                { str: 'Right three', transform: [1, 0, 0, 1, 320, 615], width: 40 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual([
            'Left wide one', 'Left wide two', 'Left wide three',
            'Right one', 'Right two', 'Right three',
        ]);
    });

    test('keeps wide aligned-baseline columns in left-then-right order', () => {
        // Same y on both sides must not collapse into label/value row-major
        // when the left runs are wide prose, not short form cells.
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'Left wide one', transform: [1, 0, 0, 1, 40, 700], width: 200 },
                { str: 'Left wide two', transform: [1, 0, 0, 1, 40, 660], width: 200 },
                { str: 'Left wide three', transform: [1, 0, 0, 1, 40, 620], width: 200 },
                { str: 'Right one', transform: [1, 0, 0, 1, 320, 700], width: 40 },
                { str: 'Right two', transform: [1, 0, 0, 1, 320, 660], width: 40 },
                { str: 'Right three', transform: [1, 0, 0, 1, 320, 620], width: 40 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual([
            'Left wide one', 'Left wide two', 'Left wide three',
            'Right one', 'Right two', 'Right three',
        ]);
    });

    describe('pages as real programs write them (#198)', () => {
        /** One item for each word, 10pt high; word spaces vary, as in justified text. */
        const words = (text, x, y, right = null) => {
            const list = text.split(' ');
            const free = list.reduce((sum, word) => sum - word.length * 5, right ? right - x : 0);
            const space = right ? free / (list.length - 1) : 3;
            let at = x;
            return list.map((str) => {
                const item = { str, transform: [10, 0, 0, 10, at, y], width: str.length * 5 };
                at += item.width + space;
                return item;
            });
        };
        const FILLER = 'some words of this line go on to the edge as text in a paper does'.split(' ');
        /** Full lines of a column; the last word of a line tells which one it is. */
        const column = (name, x, right, top, count, pitch = 12) =>
            Array.from({ length: count }, (_, i) => {
                const list = [name + i];
                const width = () => list.join('').length * 5 + list.length * 3;
                for (let k = i * 5; width() < right - x - 20; k++) list.unshift(FILLER[k % FILLER.length]);
                return words(list.join(' '), x, top - i * pitch, right);
            }).flat();
        const order = (items) => blocksFromPdfTextContent({ items })
            .map((block) => block.content).join(' ').match(/\b[A-Z][a-z]*\d*\b/g);
        const names = (name, count) => Array.from({ length: count }, (_, i) => name + i);

        test.each([['on the same baselines', 0], ['on other baselines', 5]])(
            'justified columns are read one after the other, %s', (_name, offset) => {
                expect(order([
                    ...column('L', 50, 290, 700, 12), ...column('R', 306, 546, 700 - offset, 12),
                ])).toEqual([...names('L', 12), ...names('R', 12)]);
            });

        test('three columns', () => {
            expect(order([
                ...column('A', 50, 200, 700, 8), ...column('B', 215, 365, 700, 8),
                ...column('C', 380, 530, 700, 8),
            ])).toEqual([...names('A', 8), ...names('B', 8), ...names('C', 8)]);
        });

        test('a title and a wide caption go across the columns', () => {
            expect(order([
                ...words('Title of a paper that is wide enough to go across', 170, 740),
                ...column('L', 50, 290, 700, 6), ...column('R', 306, 546, 700, 6),
                ...words('Caption under a figure that takes the whole width of the page here', 100, 600),
                ...column('M', 50, 290, 570, 6), ...column('S', 306, 546, 570, 6),
            ])).toEqual(['Title', ...names('L', 6), ...names('R', 6),
                'Caption', ...names('M', 6), ...names('S', 6)]);
        });

        test('one long line that reaches into the gutter does not mix the columns', () => {
            const left = column('L', 50, 290, 700, 12);
            left.filter((item) => item.str === 'L5')[0].width += 6;
            expect(order([...left, ...column('R', 306, 546, 700, 12)]))
                .toEqual([...names('L', 12), ...names('R', 12)]);
        });

        test('a running title above the columns is read first', () => {
            expect(order([
                ...words('Journal', 50, 760), ...words('Page7', 520, 760),
                ...column('L', 50, 290, 700, 8), ...column('R', 306, 546, 700, 8),
            ])).toEqual(['Journal', 'Page7', ...names('L', 8), ...names('R', 8)]);
        });

        test('a sentence goes on in the next column', () => {
            const text = (last, first) => blocksFromPdfTextContent({ items: [
                ...column('L', 50, 290, 700, 5), ...words(last, 50, 640, 290),
                ...words(first, 306, 700, 546), ...column('R', 306, 546, 688, 5),
            ] }).map((block) => block.content);
            const [joined, ...rest] = text('the end of this column breaks a sen\u2010',
                'tence that ends in the other column.');
            expect(joined).toContain('breaks a sentence that ends');
            expect(rest).toEqual([]);
            expect(text('the end of this column ends a sentence.',
                'then a new one starts in lowercase here')).toHaveLength(2);
        });

        test.each([
            ['a table of contents', [
                ['Introduction to this book', '3'], ['Methods that we used here', '17'],
                ['Results of all experiments', '45'], ['Discussion and an outlook', '81'],
            ]],
            ['a numbered list', [
                ['1.', 'Bring all the water to the boil first'], ['2.', 'Then add the salt and stir it well'],
                ['3.', 'Put the pasta in and wait ten minutes'], ['4.', 'Pour the water off and serve it warm'],
            ]],
            ['a table', [
                ['Paris', 'The capital of France and its largest city'], ['Rome', 'The capital of Italy, on the Tiber'],
                ['Vienna', 'The capital of Austria, on the Danube'], ['Prague', 'The capital of the Czech Republic'],
            ]],
            ['a table with three wide columns', [
                ['Finance and accounting', 'Close the books of last year', 'End of January'],
                ['Human resources department', 'Train the new team leaders', 'Middle of April'],
                ['Information technology', 'Replace the old mail server', 'Start of June'],
                ['Warehouse and logistics', 'Count the stock of all shelves', '30 September'],
            ]],
        ])('%s is read row by row', (_name, rows) => {
            const items = rows.flatMap((cells, i) => cells.flatMap((cell, k) =>
                words(cell, 50 + k * 210, 700 - i * 20)));
            expect(blocksFromPdfTextContent({ items }).map((block) => block.content).join(' '))
                .toBe(rows.flat().join(' '));
        });

        test('a turned page is read upright, and a stamp in the margin comes last', () => {
            const turned = (items) => items.map(({ transform: [, , , size, x, y], ...item }) => (
                { ...item, transform: [0, size, -size, 0, 800 - y, x] }));
            const page = [...column('L', 50, 290, 700, 8), ...column('R', 306, 546, 700, 8)];
            expect(order(turned(page))).toEqual([...names('L', 8), ...names('R', 8)]);
            expect(order([...turned(words('Stamp of the archive', 300, 780)), ...page]))
                .toEqual([...names('L', 8), ...names('R', 8), 'Stamp']);
        });
    });

    test('joins contiguous same-line fragments without inventing spaces', () => {
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'The result is', transform: [1, 0, 0, 1, 40, 720], width: 70 },
                { str: '1', transform: [1, 0, 0, 1, 118, 720], width: 5 },
                { str: '.25', transform: [1, 0, 0, 1, 123, 720], width: 12 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual(['The result is 1.25']);
    });

    test('keeps slightly offset same-line fragments in left-to-right order', () => {
        // Exact-Y sort would put the raised "42" first; baseline-tolerant
        // grouping must keep reading order. Place 42 after a word-sized gap.
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'The answer is', transform: [1, 0, 0, 1, 40, 720], width: 65 },
                { str: '42', transform: [1, 0, 0, 1, 112, 721], width: 10 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual(['The answer is 42']);
    });

    test('groups large multi-baseline pages without quadratic full-array rescans', () => {
        // 20k items within the extraction cap: six runs per baseline band.
        // Line spacing >16 so paragraph grouping keeps bands separate.
        // Assert correct band LTR order; avoid a brittle wall-clock threshold.
        const items = [];
        for (let i = 0; i < 20_000; i++) {
            const line = Math.floor(i / 6);
            const col = i % 6;
            items.push({
                str: String.fromCharCode(65 + col),
                // Tiny within-band y jitter (±0.5) still collapses into one band;
                // lines themselves are 20pt apart.
                transform: [
                    1, 0, 0, 1,
                    40 + col * 12,
                    14000 - line * 20 + (col % 2) * 0.5,
                ],
                width: 5,
            });
        }
        const blocks = blocksFromPdfTextContent({ items });
        expect(blocks).toHaveLength(Math.ceil(20_000 / 6));
        expect(blocks[0].content).toBe('A B C D E F');
        expect(blocks[1].content).toBe('A B C D E F');
        // Source must use the linear adjacent-band consume (no nested full scan).
        const fs = require('fs');
        const path = require('path');
        const source = fs.readFileSync(path.join(__dirname, '..', 'pdf-reader.js'), 'utf8');
        const fn = source.slice(
            source.indexOf('function baselineLines'),
            source.indexOf('const rightEdge'));
        expect(fn).toMatch(/while \(i < ordered\.length/);
        expect(fn).not.toMatch(/used\.has/);
    });

    test('joins font-split word fragments without a spurious space', () => {
        const blocks = blocksFromPdfTextContent({
            items: [
                { str: 'micro', transform: [1, 0, 0, 1, 40, 720], width: 28 },
                { str: 'scope', transform: [1, 0, 0, 1, 68, 720], width: 30 },
            ],
        });
        expect(blocks.map((b) => b.content)).toEqual(['microscope']);
    });

    test('rejects pages that exceed the extraction character limit', () => {
        const huge = 'x'.repeat(MAX_PDF_PAGE_TEXT_CHARS + 10);
        expect(() => blocksFromPdfTextContent({
            items: [{ str: huge, transform: [1, 0, 0, 1, 72, 720], width: 10 }],
        })).toThrow(/safe text extraction limit/);
    });
});

function fakePdfjs({
    numPages = 1,
    textByPage = {},
    openError = null,
    streamByPage = null,
    hangOpen = false,
} = {}) {
    const destroyed = { count: 0 };
    const lastParams = { value: null };
    const lastLoadingTask = { value: null };
    return {
        destroyed,
        lastParams,
        lastLoadingTask,
        getDocument(params) {
            lastParams.value = params;
            let resolveOpen;
            let rejectOpen;
            const promise = hangOpen
                ? new Promise((resolve, reject) => {
                    resolveOpen = resolve;
                    rejectOpen = reject;
                })
                : (openError
                    ? Promise.reject(openError)
                    : null);
            const pdf = {
                numPages,
                async getPage(pageNumber) {
                    const items = textByPage[pageNumber] || [];
                    return {
                        async getTextContent() {
                            return { items };
                        },
                        streamTextContent: streamByPage
                            ? () => streamByPage(pageNumber, items)
                            : undefined,
                        cleanup() {},
                    };
                },
                async cleanup() {},
            };
            const loadingTask = {
                promise: promise || Promise.resolve(pdf),
                resolveOpen,
                rejectOpen,
                async destroy() {
                    destroyed.count += 1;
                    if (rejectOpen) {
                        // Match PDF.js handshake abort: plain Error, not AbortError.
                        rejectOpen(new Error('Loading aborted'));
                        rejectOpen = null;
                        resolveOpen = null;
                    }
                },
            };
            lastLoadingTask.value = loadingTask;
            return loadingTask;
        },
    };
}

describe('openPdfDocument and page extraction with injectable PDF.js', () => {
    test('opens a multi-page text PDF and extracts pages on demand', async () => {
        const pdfjs = fakePdfjs({
            numPages: 2,
            textByPage: {
                1: [{ str: 'Hello first page.', transform: [1, 0, 0, 1, 72, 720], width: 80 }],
                2: [{ str: 'Second page text.', transform: [1, 0, 0, 1, 72, 720], width: 80 }],
            },
        });
        const session = await openPdfDocument(new ArrayBuffer(16), pdfjs);
        await assertPdfHasExtractableText(session.pdf);
        const page1 = await extractPdfPageBlocks(session.pdf, 1);
        const page2 = await extractPdfPageBlocks(session.pdf, 2);
        expect(page1[0].content).toMatch(/Hello first page/);
        expect(page2[0].content).toMatch(/Second page text/);
        await destroyPdfSession(session);
        expect(pdfjs.destroyed.count).toBe(1);
    });

    test('finds text after blank introductory pages within the page bound', async () => {
        const pdfjs = fakePdfjs({
            numPages: 4,
            textByPage: {
                1: [],
                2: [],
                3: [],
                4: [{ str: 'Late text page.', transform: [1, 0, 0, 1, 72, 720], width: 80 }],
            },
        });
        const session = await openPdfDocument(new ArrayBuffer(16), pdfjs);
        await expect(assertPdfHasExtractableText(session.pdf))
            .resolves.toEqual({ firstTextPage: 4 });
        const page4 = await extractPdfPageBlocks(session.pdf, 4);
        expect(page4[0].content).toMatch(/Late text page/);
        await destroyPdfSession(session);
    });

    test('passes packaged cMapUrl into getDocument', async () => {
        const pdfjs = fakePdfjs({
            numPages: 1,
            textByPage: {
                1: [{ str: 'Hi', transform: [1, 0, 0, 1, 72, 720], width: 10 }],
            },
        });
        const session = await openPdfDocument(new ArrayBuffer(8), pdfjs, {
            cMapUrl: 'chrome-extension://id/cmaps/',
            cMapPacked: true,
        });
        expect(pdfjs.lastParams.value.cMapUrl).toBe('chrome-extension://id/cmaps/');
        expect(pdfjs.lastParams.value.cMapPacked).toBe(true);
        expect(pdfjs.lastParams.value.useWorkerFetch).toBe(false);
        await destroyPdfSession(session);
    });

    test('session char budget counts each page once and enforces the document cap', () => {
        const budget = createPdfDocumentCharBudget();
        accountPdfPageChars(budget, 1, [{ content: 'a'.repeat(1000) }]);
        accountPdfPageChars(budget, 1, [{ content: 'a'.repeat(1000) }]);
        expect(budget.chars).toBe(1000);
        expect(budget.countedPages.size).toBe(1);
        expect(() => accountPdfPageChars(budget, 2, [{
            content: 'x'.repeat(MAX_PDF_DOCUMENT_TEXT_CHARS),
        }])).toThrow(/document text extraction limit/);
    });

    test('rejects oversized, corrupt, password, and image-only PDFs', async () => {
        await expect(openPdfDocument(new ArrayBuffer(MAX_PDF_DOCUMENT_BYTES + 1), fakePdfjs()))
            .rejects.toThrow(/32 MiB/);
        await expect(openPdfDocument(new ArrayBuffer(8), fakePdfjs({
            openError: { name: 'InvalidPDFException', message: 'Invalid PDF structure.' },
        }))).rejects.toThrow(/not a valid PDF|corrupt/i);
        await expect(openPdfDocument(new ArrayBuffer(8), fakePdfjs({
            openError: { name: 'PasswordException', message: 'No password given' },
        }))).rejects.toThrow(/password-protected/i);

        const empty = await openPdfDocument(new ArrayBuffer(8), fakePdfjs({
            numPages: 1,
            textByPage: { 1: [] },
        }));
        await expect(assertPdfHasExtractableText(empty.pdf))
            .rejects.toThrow(/no extractable text|image-only/i);
        await expect(extractPdfPageBlocks(empty.pdf, 1))
            .rejects.toThrow(/no extractable text|image-only/i);
        await destroyPdfSession(empty);
    });

    test('streamTextContent cancels early when the page exceeds the char limit', async () => {
        let cancelled = false;
        let lastCancelReason = null;
        const pdfjs = fakePdfjs({
            numPages: 1,
            textByPage: {},
            streamByPage() {
                const chunks = [
                    { items: [{ str: 'a'.repeat(60_000), transform: [1, 0, 0, 1, 10, 700], width: 10 }] },
                    { items: [{ str: 'b'.repeat(60_000), transform: [1, 0, 0, 1, 10, 680], width: 10 }] },
                ];
                let index = 0;
                return {
                    getReader() {
                        return {
                            async read() {
                                if (index >= chunks.length) return { done: true, value: undefined };
                                return { done: false, value: chunks[index++] };
                            },
                            async cancel(reason) {
                                // Match PDF.js message_handler: reason must be Error.
                                if (!(reason instanceof Error)) {
                                    throw new Error('cancel must have a valid reason');
                                }
                                cancelled = true;
                                lastCancelReason = reason;
                            },
                        };
                    },
                };
            },
        });
        const session = await openPdfDocument(new ArrayBuffer(8), pdfjs);
        await expect(extractPdfPageBlocks(session.pdf, 1))
            .rejects.toThrow(/safe text extraction limit/);
        expect(cancelled).toBe(true);
        expect(lastCancelReason).toBeInstanceOf(Error);
        expect(String(lastCancelReason.message)).toMatch(/safe text extraction limit/);
        await destroyPdfSession(session);
    });

    test('pdfStreamCancelReason always yields a plain Error for PDF.js cancel', () => {
        expect(pdfStreamCancelReason(new TypeError('x'))).toBeInstanceOf(TypeError);
        const fromString = pdfStreamCancelReason('nope');
        expect(fromString).toBeInstanceOf(Error);
        expect(fromString.name).toBe('AbortError');
        const fromDom = pdfStreamCancelReason(
            new DOMException('PDF work cancelled', 'AbortError'));
        expect(fromDom).toBeInstanceOf(Error);
        expect(fromDom).not.toBeInstanceOf(DOMException);
        expect(fromDom.name).toBe('AbortError');
    });

    test('destroyPdfSession destroys the loading task on replacement', async () => {
        const first = fakePdfjs({
            numPages: 1,
            textByPage: {
                1: [{ str: 'One', transform: [1, 0, 0, 1, 72, 720], width: 20 }],
            },
        });
        const second = fakePdfjs({
            numPages: 1,
            textByPage: {
                1: [{ str: 'Two', transform: [1, 0, 0, 1, 72, 720], width: 20 }],
            },
        });
        const sessionA = await openPdfDocument(new ArrayBuffer(8), first);
        const sessionB = await openPdfDocument(new ArrayBuffer(8), second);
        await destroyPdfSession(sessionA);
        await destroyPdfSession(sessionB);
        expect(first.destroyed.count).toBe(1);
        expect(second.destroyed.count).toBe(1);
    });

    test('assertPdfHasExtractableText aborts when isCurrent becomes false', async () => {
        const pdfjs = fakePdfjs({
            numPages: 3,
            textByPage: { 1: [], 2: [], 3: [] },
        });
        const session = await openPdfDocument(new ArrayBuffer(8), pdfjs);
        await expect(assertPdfHasExtractableText(session.pdf, {
            isCurrent: () => false,
        })).rejects.toMatchObject({ name: 'AbortError' });
        await destroyPdfSession(session);
    });

    test('destroying a pending loading session rejects open after destroy', async () => {
        const pdfjs = fakePdfjs({ hangOpen: true });
        const session = createPdfLoadingSession(new ArrayBuffer(8), pdfjs);
        const openPromise = session.open();
        // Hang until destroy; the loading task must be torn down to unblock open().
        await destroyPdfSession(session);
        expect(pdfjs.destroyed.count).toBe(1);
        await expect(openPromise).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('destroy cancels a pending stream reader before read settles', async () => {
        let cancelCount = 0;
        let lastReason = null;
        let releaseRead;
        const pdfjs = fakePdfjs({
            numPages: 1,
            textByPage: {},
            streamByPage() {
                return {
                    getReader() {
                        return {
                            async read() {
                                return new Promise((resolve) => {
                                    releaseRead = resolve;
                                });
                            },
                            async cancel(reason) {
                                if (!(reason instanceof Error)) {
                                    throw new Error('cancel must have a valid reason');
                                }
                                cancelCount += 1;
                                lastReason = reason;
                                if (releaseRead) {
                                    releaseRead({ done: true, value: undefined });
                                    releaseRead = null;
                                }
                            },
                        };
                    },
                };
            },
        });
        const session = await openPdfDocument(new ArrayBuffer(8), pdfjs);
        const extractPromise = extractPdfPageBlocks(session.pdf, 1, {
            attachStreamReader: (reader) => session.attachStreamReader(reader),
            isCurrent: () => !session._destroyed,
        });
        // Wait until the stream reader is attached, then destroy mid-read.
        for (let i = 0; i < 40 && !session.streamReader; i++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(session.streamReader).toBeTruthy();
        await destroyPdfSession(session);
        expect(cancelCount).toBeGreaterThanOrEqual(1);
        expect(lastReason).toBeInstanceOf(Error);
        await expect(extractPromise).rejects.toMatchObject({ name: 'AbortError' });
    });
});

describe('reader wiring keeps PDF paths out of overlay/audio-export', () => {
    test('reader.js destroys PDF loading tasks and cancels probes', () => {
        const fs = require('fs');
        const path = require('path');
        const source = fs.readFileSync(path.join(__dirname, '..', 'reader.js'), 'utf8');
        expect(source).toContain("from './pdf-reader.js'");
        expect(source).toContain('createPdfLoadingSession');
        expect(source).toContain('cancelPendingPdfSession');
        expect(source).toContain('destroyPdfSession');
        expect(source).toContain('pendingPdfSession');
        expect(source).toContain('attachStreamReader');
        expect(source).toContain('isCurrent');
        expect(source).toContain('cmaps/');
        expect(source).toContain('firstTextHref');
        expect(source).toContain('accountPdfPageChars');
        expect(source).not.toContain('audio-export');
    });

    test('build.js packages the Firefox-compatible PDF.js legacy worker+module', () => {
        const fs = require('fs');
        const path = require('path');
        const source = fs.readFileSync(path.join(__dirname, '..', 'build.js'), 'utf8');
        expect(source).toContain('pdfjs-dist/legacy/build/pdf.min.mjs');
        expect(source).toContain('pdfjs-dist/legacy/build/pdf.worker.min.mjs');
        expect(source).not.toMatch(
            /PDFJS_SRC\s*=\s*'node_modules\/pdfjs-dist\/build\/pdf\.min\.mjs'/);
    });

    describe('paragraph grouping', () => {
        const lines = (entries) => blocksFromPdfTextContent({
            items: entries.map(([str, y, size = 12, width = 440, x = 72]) => (
                { str, transform: [size, 0, 0, size, x, y], width })),
        }).map((block) => block.content);

        test.each([[14, 26], [20, 34], [24, 40]])(
            'joins lines at %i pt pitch and splits at a %i pt gap (#281)', (pitch, gap) => {
                expect(lines([
                    ['This sentence starts on the first line and', 700],
                    ['continues onto the second line', 700 - pitch],
                    ['of text.', 700 - 2 * pitch],
                    ['A new paragraph', 700 - 2 * pitch - gap],
                    ['follows here.', 700 - 3 * pitch - gap],
                ])).toEqual([
                    'This sentence starts on the first line and continues onto the second line of text.',
                    'A new paragraph follows here.',
                ]);
            });

        test('joins single-spaced text in a large font (#281)', () => {
            expect(lines([['Large', 700, 24], ['print', 672, 24], ['text.', 644, 24]]))
                .toEqual(['Large print text.']);
        });

        test('a small gap still separates single-spaced paragraphs (#281)', () => {
            expect(lines([
                ['One starts', 700], ['and ends.', 686, 12, 200],
                ['Two starts', 669], ['and ends.', 655, 12, 200],
            ])).toEqual(['One starts and ends.', 'Two starts and ends.']);
        });

        test('single-spaced footnotes do not split double-spaced text (#281)', () => {
            expect(lines([
                ['Body one', 700], ['two', 672], ['three', 644], ['four.', 616, 12, 200],
                ['Note one', 560, 10], ['two', 548, 10], ['three', 536, 10], ['four.', 524, 10],
            ])).toEqual(['Body one two three four.', 'Note one two three four.']);
        });

        test('a raised footnote marker does not split its paragraph (#281)', () => {
            expect(lines([
                ['Body one', 700], ['two is a longer run of body text', 679, 12, 300],
                ['1', 684, 8, 4, 372], ['three', 679, 12, 130, 380], ['four.', 658],
                // Runs are sorted by height, so the marker comes before its line.
            ])).toEqual(['Body one 1 two is a longer run of body text three four.']);
        });

        test.each([
            ['a letter', [['Dear Ms. Smith,', 700, 12, 85],
                ['Thank you for your letter.', 674, 12, 135], ['Kind regards,', 648, 12, 70]]],
            ['a double-spaced list', [['Opening remarks', 700, 12, 88],
                ['Budget review', 672, 12, 76], ['New members', 644, 12, 74]]],
        ])('keeps the one-line paragraphs of %s apart (#281)', (_name, entries) => {
            expect(lines(entries)).toEqual(entries.map(([text]) => text));
        });

        test('joins a narrow column of widely spaced text (#281)', () => {
            expect(lines([
                ['The committee read the', 700, 11, 140], ['report and decided to', 675, 11, 136],
                ['publish it.', 650, 11, 60], ['Then the members of', 625, 11, 130], ['it left.', 600, 11, 40],
            ])).toEqual(['The committee read the report and decided to publish it.',
                'Then the members of it left.']);
        });

        test('single-spaced quotations do not split double-spaced text (#281)', () => {
            expect(lines([
                ['Body one', 700], ['two', 672], ['three', 644], ['four.', 616, 12, 200],
                ['Quoted one', 580], ['two', 566], ['three', 552], ['four.', 538, 12, 200],
            ])).toEqual(['Body one two three four.', 'Quoted one two three four.']);
        });

        test('keeps lettered clauses apart (#281)', () => {
            const clauses = [['a. The tenant pays.', 700], ['b. The landlord repairs.', 680],
                ['iii) Both sign.', 660]];
            expect(lines(clauses)).toEqual(clauses.map(([text]) => text));
        });

        test('keeps a large title apart from the line below it (#281)', () => {
            expect(lines([
                ['Annual Report', 700, 60, 350], ['Prepared by the committee', 670, 12, 140],
            ])).toEqual(['Annual Report', 'Prepared by the committee']);
        });

        test('keeps a heading apart from double-spaced text (#281)', () => {
            expect(lines([
                ['Methods', 700, 12, 50], ['Body one', 672], ['two', 644], ['three.', 616],
            ])).toEqual(['Methods', 'Body one two three.']);
        });

        test('one-line paragraphs do not raise the pitch of single-spaced text (#281)', () => {
            expect(lines([
                ['One.', 700], ['Two.', 672], ['Three.', 644],
                ['Four starts', 616], ['and goes', 602], ['on.', 588],
            ])).toEqual(['One.', 'Two.', 'Three.', 'Four starts and goes on.']);
        });

        test.each([
            ['a soft hyphen', 'The infor\u00ad', 'mation was useful.', 'The information was useful.'],
            ['a soft hyphen between digits', 'See pages 10\u00ad', '12 for more.', 'See pages 10-12 for more.'],
            ['U+2010', 'The infor\u2010', 'mation was useful.', 'The information was useful.'],
            ['U+2010 before a short ending', 'It has no informa\u2010', 'tion. None.', 'It has no information. None.'],
            ['U+2010 before a capital', 'The Anglo\u2010', 'Saxon era.', 'The Anglo\u2010Saxon era.'],
            ['U+2011', 'A well\u2011', 'known fact.', 'A well\u2011known fact.'],
            ['an ASCII hyphen', 'A well-', 'known fact.', 'A well-known fact.'],
        ])('joins a word split by %s (#282)', (_name, first, second, expected) => {
            expect(lines([[first, 700], [second, 686]])).toEqual([expected]);
        });

        test.each([
            ['the same word', 'compiler', 'A com-', 'piler runs.', 'A compiler runs.'],
            ['another form of it', 'compilers', 'It com-', 'piles.', 'It com-piles.'],
            ['a longer form of it', 'Interpreters', 'An inter-', 'preter runs.', 'An interpreter runs.'],
            ['a shorter form of it', 'discover', 'We discov-', 'ered it.', 'We discovered it.'],
            ['both spellings', 'runtime and run-time', 'The run-', 'time is short.', 'The run-time is short.'],
            ['only a part of it', 'known', 'A well-', 'known fact.', 'A well-known fact.'],
            ['a word with the same start', 'interpreter', 'From interpreter-', 'to native.', 'From interpreter-to native.'],
        ])('an ASCII hyphen at the end of a line, with %s on the page (#198)', (_name, seen, first, second, expected) => {
            expect(lines([[`Seen: ${seen}.`, 740], [first, 700], [second, 686]]))
                .toEqual([`Seen: ${seen}.`, expected]);
        });

        test('a hyphen at the end of the page stays (#198)', () => {
            expect(lines([['The words preundefined and pre-', 700]])).toEqual(['The words preundefined and pre-']);
        });

        test('reads a soft hyphen inside a line as a hyphen (#282)', () => {
            expect(lines([['Pages 10\u00ad12 of the well\u00adknown report.', 700]]))
                .toEqual(['Pages 10-12 of the well-known report.']);
        });
    });
});
