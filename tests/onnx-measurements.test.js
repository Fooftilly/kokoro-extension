/** @jest-environment node */
/** A model that was not measured, or that fails a sentence, never passes (#214, #217). */
const { spawnSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const helper = pathToFileURL(path.join(__dirname, '..', 'scripts', 'onnx-measurements.mjs')).href;

/** Jest does not load .mjs files here, so Node runs the expression. */
function evaluate(expression) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
import * as m from ${JSON.stringify(helper)};
console.log(JSON.stringify(${expression}));`], { encoding: 'utf8' });
    if (child.status !== 0) throw new Error(child.stderr);
    return JSON.parse(child.stdout);
}

const good = { text: 'Rice is served.', synthesisMs: 3000, audioSeconds: 2, heard: 'rice is served' };
const judge = (measured) => evaluate(`(() => {
    const summary = m.summarize(${JSON.stringify(measured)});
    return { summary, problems: m.problemsOf(summary) };
})()`);

test('counts wrong, missing and added words, not capitals or punctuation', () => {
    const cases = [
        ["It's a well-known dish.", "it's a well known dish", { errors: 0, words: 5 }],
        ['Rice is served.', 'Ice is served', { errors: 1, words: 3 }],
        ['Rice is served.', 'Rice served', { errors: 1, words: 3 }],
        ['Rice is served.', 'Rice is now served', { errors: 1, words: 3 }],
        ['Rice is served.', '', { errors: 3, words: 3 }],
    ];
    const results = evaluate(`${JSON.stringify(cases)}.map(([a, b]) => m.wordErrors(a, b))`);
    expect(results).toEqual(cases.map(([, , expected]) => expected));
});

test('a model passes when every sentence is spoken and understood', () => {
    const { summary, problems } = judge({ wasmMemoryMB: 240, sentences: [good, good] });
    expect(summary).toEqual({ sentences: 2, failedSentences: 0, realTimeFactor: 1.5,
        wasmMemoryMB: 240, wordErrorRate: 0 });
    expect(problems).toEqual([]);
});

test('a sentence without audio, wrong words or too much memory fails the model', () => {
    const failed = { text: 'Smoky fires.', error: 'PCM sample must be finite' };
    expect(judge({ wasmMemoryMB: 240, sentences: [good, failed] }).problems)
        .toEqual(['failedSentences is 1, more than 0']);
    expect(judge({ wasmMemoryMB: 600, sentences: [{ ...good, heard: 'ice is served' }] }).problems)
        .toEqual([expect.stringMatching(/^wordErrorRate/), expect.stringMatching(/^wasmMemoryMB/)]);
});

test('what was not measured does not pass', () => {
    const { heard: _, ...silent } = good;
    expect(judge({ sentences: [good, silent] }).problems)
        .toEqual(['wordErrorRate was not measured', 'wasmMemoryMB was not measured']);
    expect(judge({ sentences: [] }).problems).toEqual(['no sentence was spoken']);
});
