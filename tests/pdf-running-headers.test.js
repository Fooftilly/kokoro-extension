/** @jest-environment node */
/** Headers and footers that a PDF repeats on its pages (#198). */
import { extractPdfPageBlocks } from '../pdf-reader.js';

const line = (str, y, size = 10, x = 50) =>
    ({ str, transform: [size, 0, 0, size, x, y], width: str.length * 5 });

/** A document with these text items on each page. */
function documentOf(...pages) {
    const reads = [];
    return {
        reads,
        numPages: pages.length,
        getPage: async (number) => {
            reads.push(number);
            const items = pages[number - 1];
            if (items instanceof Error) throw items;
            return { getTextContent: async () => ({ items }) };
        },
    };
}

const read = async (pdf, page) => (await extractPdfPageBlocks(pdf, page))
    .map(({ content, role }) => (role ? `[${content}]` : content));

const body = (word) => [line(`${word} begins here.`, 700), line(`${word} ends here.`, 660)];
const bodyOf = (word) => [`${word} begins here.`, `${word} ends here.`];

test('a header and a footer with the page number can be skipped', async () => {
    const pdf = documentOf(...['One', 'Two', 'Three'].map((word, i) => [
        line('Journal of Reading, Volume 12', 760, 8), ...body(word), line(`Page ${i + 1} of 3`, 40, 8),
    ]));
    for (const [i, word] of ['One', 'Two', 'Three'].entries()) {
        expect(await read(pdf, i + 1))
            .toEqual(['[Journal of Reading, Volume 12]', ...bodyOf(word), `[Page ${i + 1} of 3]`]);
    }
    // Page 1 was not read again to compare it with pages 2 and 3.
    expect(pdf.reads.filter((page) => page === 1)).toHaveLength(1);
});

test('left and right pages have headers of their own, here without space below', async () => {
    const page = (word, header) => [line(header, 712), ...body(word)];
    const pdf = documentOf(page('One', '2 The Author'), page('Two', 'The Title 3'),
        page('Three', '4 The Author'), page('Four', 'The Title 5'));
    expect(await read(pdf, 2)).toEqual(['[The Title 3]', ...bodyOf('Two')]);
    expect(await read(pdf, 3)).toEqual(['[4 The Author]', ...bodyOf('Three')]);
});

test.each([
    ['another place', [line('Summary', 760)], [line('Summary', 740)]],
    ['another text', [line('Methods', 760)], [line('Results', 760)]],
    ['a number that does not count the pages', [line('Room 5', 760)], [line('Room 9', 760)]],
    ['a heading', [line('Lesson 1', 760, 18)], [line('Lesson 2', 760, 18)]],
    ['a heading in the size of the text', [line('Exercise 1', 760)], [line('Exercise 2', 760)]],
])('a first line is read when the next page has %s', async (_name, first, second) => {
    const pdf = documentOf([...first, ...body('One')], [...second, ...body('Two')]);
    expect(await read(pdf, 1)).toEqual([first[0].str, ...bodyOf('One')]);
});

test('a name with the page number at the right is a header', async () => {
    const page = (number, word) => [line(`Smith ${number}`, 760, 10, 500), ...body(word)];
    expect(await read(documentOf(page(1, 'One'), page(2, 'Two')), 1)).toEqual(['[Smith 1]', ...bodyOf('One')]);
});

test('a number above the footer is not the page number', async () => {
    const page = (number) => [line('Contents', 700), line('4', 660), line(`${number}`, 40)];
    expect(await read(documentOf(page(1), [...body('Two'), line('2', 40)]), 1)).toEqual(['Contents', '4', '[1]']);
});

test('a neighbour that cannot be read does not matter, but a cancelled read stops', async () => {
    const page = [line('Header', 760), ...body('One')];
    expect(await read(documentOf(page, new Error('broken page')), 1)).toEqual(['Header', ...bodyOf('One')]);
    const abort = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    await expect(read(documentOf(page, abort), 1)).rejects.toBe(abort);
});
