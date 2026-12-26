/** @jest-environment jsdom */
const { execFileSync } = require('child_process');
const path = require('path');
const JSZip = require('jszip');

/** In Node itself: esbuild does not work with the globals of jsdom. */
const bundleEpubjs = () => JSON.parse(execFileSync(process.execPath,
    ['-e', "require('./scripts/bundle-epubjs').bundleEpubjs().then(bundle => console.log(JSON.stringify(bundle)))"],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8' }));

async function createBook() {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file('META-INF/container.xml', '<?xml version="1.0"?>' +
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>' +
        '<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    zip.file('OEBPS/content.opf', '<?xml version="1.0"?>' +
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">' +
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">x</dc:identifier>' +
        '<dc:title>Test book</dc:title><dc:language>en</dc:language></metadata><manifest>' +
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' +
        '<item id="one" href="text/one.xhtml" media-type="application/xhtml+xml"/>' +
        '<item id="two" href="text/two.xhtml" media-type="application/xhtml+xml"/>' +
        '<item id="image" href="image.png" media-type="image/png"/></manifest>' +
        '<spine><itemref idref="one"/><itemref idref="two"/></spine></package>');
    zip.file('OEBPS/nav.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
        '<body><nav epub:type="toc"><ol><li><a href="text/one.xhtml">One</a>' +
        '<ol><li><a href="text/one.xhtml#part">Part</a></li></ol></li>' +
        '<li><a href="text/two.xhtml">Two</a></li></ol></nav></body></html>');
    for (const name of ['one', 'two']) {
        zip.file(`OEBPS/text/${name}.xhtml`, '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>T</title></head>' +
            `<body><p id="part">Chapter ${name} &amp; more.</p><img src="../image.png" alt=""/></body></html>`);
    }
    zip.file('OEBPS/image.png', 'picture');
    return zip.generateAsync({ type: 'uint8array' });
}

describe('epub.js bundle (#445)', () => {
    let bundle;

    beforeAll(() => {
        bundle = bundleEpubjs();
        window.JSZip = JSZip;
        URL.createObjectURL = () => 'blob:https://reader.test/1'; // jsdom has none.
        URL.revokeObjectURL = () => {};
        window.eval(bundle.code);
    });
    afterAll(() => {
        delete window.JSZip;
        delete window.ePub;
        delete URL.createObjectURL;
        delete URL.revokeObjectURL;
    });

    async function openBook() {
        const data = await createBook();
        const book = window.ePub();
        await book.open(data.buffer);
        await book.ready;
        return book;
    }

    test('is the same each time, and has no XML parser, viewer or offline storage', () => {
        expect(bundleEpubjs()).toEqual(bundle);
        expect(bundle.code).not.toMatch(/xmldom|entityMap|localforage|indexedDB|createElement\("iframe"\)|new Function|\beval\(/i);
        expect(bundle.code.length).toBeLessThan(70_000);
        expect(bundle.licenses).toContain('Copyright (c) 2013, FuturePress');
        expect(bundle.licenses).toMatch(/^event-emitter [\d.]+$/m);
    });

    test('opens a book as the reader does', async () => {
        const book = await openBook();
        expect(book.navigation.toc.map(({ label, href }) => [label.trim(), href])).toEqual(
            [['One', 'text/one.xhtml'], ['Two', 'text/two.xhtml']]);
        expect(book.navigation.toc[0].subitems).toHaveLength(1);
        expect(book.spine.spineItems.map(({ href }) => href)).toEqual(['text/one.xhtml', 'text/two.xhtml']);
        expect(book.spine.manifest.one.type).toBe('application/xhtml+xml');

        const section = book.spine.get('text/two.xhtml');
        const root = await section.load(book.load.bind(book));
        expect(root.querySelector('p').textContent).toBe('Chapter two & more.');
        section.unload();
        await expect(book.archive.getText(book.resolve(section.url))).resolves.toContain('Chapter two &amp; more.');
        const image = await book.archive.getBlob(book.resolve('image.png'));
        expect(image.size).toBe(7);

        expect(() => book.destroy()).not.toThrow();
    });

    test('refuses a file that is no book', async () => {
        await expect(window.ePub().open(new ArrayBuffer(8))).rejects.toBeDefined();
    });
});
