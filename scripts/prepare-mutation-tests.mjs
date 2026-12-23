/**
 * Stryker (#225) sees which mutants a test covers only in its own Jest
 * environments. Stryker runs this in its temporary copy of the sources, where it
 * points the tests that name an environment to the matching one.
 */
import fs from 'node:fs';
import path from 'node:path';

if (!process.cwd().split(path.sep).includes('.stryker-tmp')) {
    throw new Error('This changes the tests. Only Stryker may run it, in its own copy.');
}
for (const name of fs.readdirSync('tests')) {
    if (!name.endsWith('.test.js')) continue;
    const file = path.join('tests', name);
    const source = fs.readFileSync(file, 'utf8');
    const changed = source.replace(/@jest-environment (jsdom|node)\b/,
        '@jest-environment @stryker-mutator/jest-runner/jest-env/$1');
    if (changed !== source) fs.writeFileSync(file, changed);
}
