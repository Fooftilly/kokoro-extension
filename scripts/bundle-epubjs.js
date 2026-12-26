/**
 * epub.js for the document reader (#445), made from the unchanged source files of the
 * package. The published file also has a viewer for the pages of a book, offline storage
 * and an old XML parser. The reader uses none of them, so they are left out here.
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const MODULES_NAME = 'node_modules/';
const MODULES = path.join(ROOT, MODULES_NAME);
const SOURCE = path.join(MODULES, 'epubjs', 'src');

/** Files that book.js loads and the reader never uses. Everything that only they load goes with them. */
const UNUSED_FILES = ['rendition', 'locations', 'store'].map(name => path.join(SOURCE, name));

/** What a package is replaced with: something that the browser or an earlier script has. */
const REPLACED_PACKAGES = {
    '@xmldom/xmldom': 'export const DOMParser = globalThis.DOMParser;',
    'jszip/dist/jszip': 'export default globalThis.JSZip;',
};

// Book makes a Locations at once, and calls destroy() of it at the end.
const UNUSED = 'export default class Unused { destroy() {} }';

const ENTRY = `import Book from ${JSON.stringify(path.join(SOURCE, 'book.js'))};
globalThis.ePub = (url, options) => new Book(url, options);`;

/** Fails if an update of epub.js brings a left-out part back under another name. */
function checkContents(inputs, replaced) {
    const missing = [...UNUSED_FILES, ...Object.keys(REPLACED_PACKAGES)].filter(name => !replaced.has(name));
    if (missing.length) throw new Error('epub.js no longer loads ' + missing.join(', '));
    const unexpected = inputs.filter(file => /xmldom|localforage|marks-pane|epubjs\/src\/managers/.test(file));
    if (unexpected.length) throw new Error('The epub.js bundle contains ' + unexpected.join(', '));
}

/** "node_modules/type/function/is.js" as "node_modules/type" */
function findPackageFolder(file) {
    const start = file.lastIndexOf(MODULES_NAME) + MODULES_NAME.length;
    const parts = file.slice(start).split('/');
    return file.slice(0, start) + parts.slice(0, parts[0].startsWith('@') ? 2 : 1).join('/');
}

/** The licence of each package in the bundle. path-webpack only names it in its package.json. */
function collectLicenses(inputs) {
    const folders = [...new Set(inputs.map(findPackageFolder))].sort((a, b) => a.localeCompare(b, 'en'));
    return folders.map(name => {
        const folder = path.join(ROOT, name);
        const { version, license, repository } = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
        const file = fs.readdirSync(folder).find(entry => /^licen[sc]e/i.test(entry));
        const text = file ? fs.readFileSync(path.join(folder, file), 'utf8').trim()
            : `Licence: ${license}\nSource: ${repository?.url || repository}`;
        const title = `${name.slice(name.lastIndexOf(MODULES_NAME) + MODULES_NAME.length)} ${version}`;
        return `${title}\n${'='.repeat(title.length)}\n\n${text}\n`;
    }).join('\n\n');
}

/** @returns {Promise<{ code: string, licenses: string }>} */
async function bundleEpubjs() {
    const replaced = new Set();
    const leaveOut = {
        name: 'leave-out-unused',
        setup(build) {
            build.onResolve({ filter: /^\.\.?\// }, ({ path: name, resolveDir }) => {
                const file = path.resolve(resolveDir, name);
                if (!UNUSED_FILES.includes(file)) return undefined;
                replaced.add(file);
                return { path: file, namespace: 'unused' };
            });
            build.onResolve({ filter: /^(?:@xmldom\/|jszip)/ }, ({ path: name }) => {
                if (!Object.hasOwn(REPLACED_PACKAGES, name)) return undefined;
                replaced.add(name);
                return { path: name, namespace: 'replaced' };
            });
            build.onLoad({ filter: /.*/, namespace: 'unused' }, () => ({ contents: UNUSED }));
            build.onLoad({ filter: /.*/, namespace: 'replaced' },
                ({ path: name }) => ({ contents: REPLACED_PACKAGES[name] }));
        },
    };
    const { outputFiles, metafile } = await esbuild.build({
        stdin: { contents: ENTRY, resolveDir: ROOT, sourcefile: 'epubjs-entry.js' },
        absWorkingDir: ROOT,
        bundle: true,
        minify: true,
        format: 'iife',
        target: 'es2022',
        define: { global: 'globalThis' },
        banner: { js: '/*! epub.js, made by scripts/bundle-epubjs.js. Licences: epubjs-LICENSES.txt */' },
        plugins: [leaveOut],
        metafile: true,
        write: false,
    });
    const inputs = Object.keys(metafile.inputs).filter(file => file.startsWith(MODULES_NAME));
    checkContents(inputs, replaced);
    return { code: outputFiles[0].text, licenses: collectLicenses(inputs) };
}

module.exports = { bundleEpubjs };
