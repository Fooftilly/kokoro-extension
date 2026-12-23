/**
 * Checks that `npm run knip` and `npm run knip:shipped` can find something (#226).
 * Adds to a temporary copy of the sources a file and a dependency that nothing
 * uses, a pair that only a test uses, and a page script. Expects both runs to
 * report the first pair, only the second run the other, and neither the script.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'kokoro-knip-'));
const { scripts } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function findings(script) {
    const knip = path.join(root, 'node_modules', 'knip', 'bin', 'knip.js');
    const { status, stdout, stderr } = spawnSync(process.execPath,
        [knip, ...scripts[script].split(' ').slice(1), '--reporter', 'json'], { cwd: copy, encoding: 'utf8' });
    // 1 means that there are findings; anything higher, that Knip itself failed.
    if (status !== 0 && status !== 1) throw new Error('Knip failed: ' + stderr);
    const names = (type) => JSON.parse(stdout).issues
        .flatMap((issue) => (issue[type] || []).map(({ name }) => name));
    return { files: names('files'), dependencies: names('dependencies') };
}

try {
    const skipped = new Set(['.env', '.git', 'dist', 'node_modules'].map((name) => path.join(root, name)));
    fs.cpSync(root, copy, { recursive: true, filter: (source) => !skipped.has(source) });
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'), 'junction');
    const expected = {
        knip: { files: ['unused-fixture.js'], dependencies: ['unused-fixture'] },
        'knip:shipped': {
            files: ['tested-fixture.js', 'unused-fixture.js'],
            dependencies: ['tested-fixture', 'unused-fixture'],
        },
    };
    const before = Object.fromEntries(Object.keys(expected).map((script) => [script, findings(script)]));

    const write = (file, text) => fs.writeFileSync(path.join(copy, file), text);
    write('unused-fixture.js', 'console.log(1);\n');
    write('tested-fixture.js', 'console.log(2);\n');
    write('tests/knip-fixture.test.js', "import '../tested-fixture.js';\nimport 'tested-fixture';\n");
    write('page-fixture.js', 'console.log(3);\n');
    fs.appendFileSync(path.join(copy, 'popup.html'), '<script src="page-fixture.js"></script>\n');
    const manifest = JSON.parse(fs.readFileSync(path.join(copy, 'package.json'), 'utf8'));
    Object.assign(manifest.dependencies, { 'unused-fixture': '1.0.0', 'tested-fixture': '1.0.0' });
    write('package.json', JSON.stringify(manifest, null, 2));

    for (const [script, types] of Object.entries(expected)) {
        const after = findings(script);
        for (const [type, names] of Object.entries(types)) {
            const added = after[type].filter((name) => !before[script][type].includes(name)).sort();
            if (JSON.stringify(added) !== JSON.stringify(names)) {
                throw new Error(`npm run ${script}: expected ${JSON.stringify(names)} as the new ` +
                    `${type} findings, got ${JSON.stringify(added)}`);
            }
        }
    }
    console.log('Knip reports unused files and dependencies, also those that only a test uses, ' +
        'and accepts a page script.');
} finally {
    fs.rmSync(copy, { recursive: true, force: true });
}
