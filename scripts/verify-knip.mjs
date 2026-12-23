/**
 * Checks that `npm run knip` can find something (#226): adds an unused file and
 * an unused dependency to a temporary copy of the sources, and expects both, and
 * nothing for a page script, to be reported on top of the current findings.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'kokoro-knip-'));

function findings() {
    const knip = path.join(root, 'node_modules', 'knip', 'bin', 'knip.js');
    const { status, stdout, stderr } = spawnSync(process.execPath,
        [knip, '--no-config-hints', '--reporter', 'json'], { cwd: copy, encoding: 'utf8' });
    // 1 means that there are findings; anything higher, that Knip itself failed.
    if (status !== 0 && status !== 1) throw new Error('Knip failed: ' + stderr);
    const names = (type) => JSON.parse(stdout).issues
        .flatMap((issue) => (issue[type] || []).map(({ name }) => name));
    return { files: names('files'), dependencies: names('dependencies') };
}

try {
    // Files that are not committed yet count too, for a run before the commit.
    const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
        { cwd: root, encoding: 'utf8' })
        .split('\0').filter((file) => file && fs.existsSync(path.join(root, file)));
    for (const file of files) {
        fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
        fs.copyFileSync(path.join(root, file), path.join(copy, file));
    }
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'), 'junction');
    const before = findings();

    fs.writeFileSync(path.join(copy, 'unused-fixture.js'), 'console.log(1);\n');
    fs.writeFileSync(path.join(copy, 'page-fixture.js'), 'console.log(2);\n');
    fs.appendFileSync(path.join(copy, 'popup.html'), '<script src="page-fixture.js"></script>\n');
    const manifest = JSON.parse(fs.readFileSync(path.join(copy, 'package.json'), 'utf8'));
    manifest.dependencies['unused-fixture'] = '1.0.0';
    fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify(manifest, null, 2));
    const after = findings();

    for (const [type, expected] of [['files', 'unused-fixture.js'], ['dependencies', 'unused-fixture']]) {
        const added = after[type].filter((name) => !before[type].includes(name));
        if (added.length !== 1 || added[0] !== expected) {
            throw new Error(`Expected ${expected} as the only new ${type} finding, got ` +
                JSON.stringify(added));
        }
    }
    console.log('Knip reports an unused file and an unused dependency, and accepts a page script.');
} finally {
    fs.rmSync(copy, { recursive: true, force: true });
}
