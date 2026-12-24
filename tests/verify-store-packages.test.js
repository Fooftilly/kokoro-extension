/** @jest-environment node */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');

const script = path.join(__dirname, '..', 'scripts', 'verify-store-packages.mjs');
const manifest = { manifest_version: 3, version: '1.2.3', permissions: ['storage'] };
const built = { 'manifest.json': JSON.stringify(manifest), 'pages/a.js': 'a()' };
let folder;

const verify = (...options) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...options],
        { cwd: folder, encoding: 'utf8' });
    return { status, output: stdout + stderr };
};

function write(name, content) {
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

function zip(files) {
    const archive = new AdmZip();
    for (const [name, content] of Object.entries(files)) archive.addFile(name, Buffer.from(content));
    return archive.toBuffer();
}

const writePackage = (browser, files, version = '1.2.3') =>
    write(`dist/package/kokoro-extension-${browser}-${version}.zip`, zip(files));

beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kokoro-packages-'));
    write('package.json', JSON.stringify({ version: '1.2.3' }));
    for (const browser of ['chrome', 'firefox']) {
        for (const [name, content] of Object.entries(built)) write(`dist/${browser}/${name}`, content);
        writePackage(browser, built);
    }
});

afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

test('passes when both packages hold exactly the built files', () => {
    const { status, output } = verify();
    expect(output).toContain('kokoro-extension-firefox-1.2.3.zip: 2 files, version 1.2.3');
    expect(status).toBe(0);
});

test.each([
    ['a file is missing', { 'manifest.json': built['manifest.json'] }, 'missing: pages/a.js'],
    ['a file does not belong', { ...built, '.env': 'x' }, 'not in the build: .env'],
    ['a file is different', { ...built, 'pages/a.js': 'b()' }, 'different: pages/a.js'],
    ['it has a signature folder', { ...built, 'META-INF/x': '' }, 'not in the build: META-INF/x'],
])('fails when %s', (_, files, problem) => {
    writePackage('firefox', files);
    const { status, output } = verify();
    expect(output).toContain(problem);
    expect(status).not.toBe(0);
});

test('fails when the build has another version than package.json', () => {
    write('package.json', JSON.stringify({ version: '1.2.4' }));
    for (const browser of ['chrome', 'firefox']) writePackage(browser, built, '1.2.4');
    expect(verify().output).toContain('version 1.2.3 instead of 1.2.4');
});

describe('a file from the store', () => {
    const crx = (files) => {
        const header = Buffer.from('signature');
        const start = Buffer.alloc(12);
        start.write('Cr24');
        start.writeUInt32LE(3, 4);
        start.writeUInt32LE(header.length, 8);
        return Buffer.concat([start, header, zip(files)]);
    };
    const storeManifest = (changes) => JSON.stringify({
        update_url: 'https://clients2.google.com/service/update2/crx', key: 'k',
        differential_fingerprint: '1.f', ...manifest, ...changes,
    }, null, 3);
    const signature = { '_metadata/verified_contents.json': '[]', 'manifest.fingerprint': '1.f' };

    test('passes with a signature and what the Chrome Web Store adds', () => {
        write('a.xpi', zip({ ...built, 'META-INF/mozilla.rsa': 's', 'META-INF/manifest.mf': 'm' }));
        write('a.crx', crx({ ...built, ...signature, 'manifest.json': storeManifest() }));
        expect(verify('--signed', 'firefox', 'a.xpi').output).toContain('1.2.3, signed');
        expect(verify('--signed', 'chrome', 'a.crx').output).toContain('1.2.3, signed');
    });

    test('a fingerprint is not a signature', () => {
        write('a.crx', crx({ ...built, 'manifest.fingerprint': '1.f' }));
        expect(verify('--signed', 'chrome', 'a.crx').output).toContain('not signed');
    });

    test('fails without a signature or with other permissions', () => {
        write('a.xpi', zip(built));
        write('a.crx', crx({ ...built, ...signature,
            'manifest.json': storeManifest({ permissions: ['storage', 'tabs'] }) }));
        expect(verify('--signed', 'firefox', 'a.xpi').output).toContain('not signed');
        expect(verify('--signed', 'chrome', 'a.crx').output).toContain('different: manifest.json');
    });
});
