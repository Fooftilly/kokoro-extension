/**
 * Release check (#216). See docs/release-checklist.md. Run `npm run package` first.
 *
 *   node scripts/verify-store-packages.mjs
 *       The ZIP files for the stores hold exactly the built files, in this version.
 *   node scripts/verify-store-packages.mjs --signed chrome|firefox <file.crx|file.xpi>
 *       A file that a store has signed holds the same files, and a signature.
 *
 * It does not check if a signature is valid: the browser does that when it installs the file.
 */
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import AdmZip from 'adm-zip';

/** What a store adds to a package. `added` matches the paths, `signature` must be there. */
const STORES = {
    chrome: {
        added: /^(?:_metadata\/|manifest\.fingerprint$)/,
        signature: '_metadata/verified_contents.json',
    },
    firefox: { added: /^META-INF\//, signature: 'META-INF/mozilla.rsa' },
};

/** Path to content, for each file in a ZIP or CRX file. */
function filesInPackage(data) {
    // A CRX file is a ZIP file after "Cr24", a version, the header's length, and the header.
    const start = data.toString('latin1', 0, 4) === 'Cr24' ? 12 + data.readUInt32LE(8) : 0;
    return new Map(new AdmZip(data.subarray(start)).getEntries()
        .filter((entry) => !entry.isDirectory)
        .map((entry) => [entry.entryName, entry.getData()]));
}

async function filesInFolder(folder) {
    const entries = await readdir(folder, { recursive: true, withFileTypes: true });
    return new Map(await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
        const file = path.join(entry.parentPath, entry.name);
        return [path.relative(folder, file).split(path.sep).join('/'), await readFile(file)];
    })));
}

/** The Chrome Web Store writes the manifest again, with fields of its own. */
function sameManifest(signed, built) {
    const {
        key: _key, update_url: _updateUrl, differential_fingerprint: _fingerprint, ...manifest
    } = JSON.parse(signed);
    const expected = JSON.parse(built);
    const names = Object.keys({ ...manifest, ...expected });
    return names.every((name) => JSON.stringify(manifest[name]) === JSON.stringify(expected[name]));
}

function differences(browser, packaged, built, isSigned) {
    const isSame = (name) => packaged.get(name).equals(built.get(name)) ||
        (isSigned && browser === 'chrome' && name === 'manifest.json' &&
            sameManifest(packaged.get(name), built.get(name)));
    const isAdded = (name) => isSigned && STORES[browser].added.test(name);
    return [
        ...[...built.keys()].filter((name) => !packaged.has(name)).map((name) => `missing: ${name}`),
        ...[...packaged.keys()].filter((name) => !built.has(name) && !isAdded(name))
            .map((name) => `not in the build: ${name}`),
        ...[...built.keys()].filter((name) => packaged.has(name) && !isSame(name))
            .map((name) => `different: ${name}`),
        ...(isSigned && !packaged.has(STORES[browser].signature) ? ['not signed'] : []),
    ];
}

async function verify(browser, file, version, isSigned = false) {
    const built = await filesInFolder(path.join('dist', browser));
    if (!built.has('manifest.json')) throw new Error(`dist/${browser} is not built`);
    const problems = differences(browser, filesInPackage(await readFile(file)), built, isSigned);
    const builtVersion = JSON.parse(built.get('manifest.json')).version;
    if (builtVersion !== version) problems.push(`version ${builtVersion} instead of ${version}`);
    if (problems.length) throw new Error(`${file}\n  ${problems.join('\n  ')}`);
    console.log(`${file}: ${built.size} files, version ${version}${isSigned ? ', signed' : ''}`);
}

const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const [option, browser, file] = process.argv.slice(2);
if (option === '--signed' && STORES[browser] && file) {
    await verify(browser, file, version, true);
} else if (!option) {
    for (const name of Object.keys(STORES)) {
        await verify(name, `dist/package/kokoro-extension-${name}-${version}.zip`, version);
    }
} else {
    throw new Error('Usage: node scripts/verify-store-packages.mjs [--signed chrome|firefox <file>]');
}
