/**
 * What the numbers of scripts/measure-onnx-model.mjs mean (#214, #217). A number that is
 * missing never counts as good. See docs/onnx-model-measurements.md.
 */
export const LIMITS = Object.freeze({
    failedSentences: 0,
    wordErrorRate: 0.1,
    wasmMemoryMB: 512,
});

const wordsOf = (text) => text.toLowerCase().replaceAll('-', ' ').replace(/[^a-z0-9' ]/g, '')
    .split(' ').filter(Boolean);

/** Fewest words to add, leave out or replace, and the number of words expected. */
export function wordErrors(expectedText, heardText) {
    const expected = wordsOf(expectedText);
    const heard = wordsOf(heardText);
    let row = heard.map((_, index) => index + 1);
    expected.forEach((word, position) => {
        let diagonal = position;
        let left = position + 1;
        row = row.map((above, index) => {
            left = Math.min(above + 1, left + 1, diagonal + (word === heard[index] ? 0 : 1));
            diagonal = above;
            return left;
        });
    });
    return { errors: heard.length ? row.at(-1) : expected.length, words: expected.length };
}

const sum = (values) => values.reduce((total, value) => total + value, 0);

/**
 * @param {{ wasmMemoryMB?: number, sentences: Array<{ text: string, error?: string,
 *     synthesisMs?: number, audioSeconds?: number, heard?: string }> }} measured
 */
export function summarize({ wasmMemoryMB, sentences }) {
    const spoken = sentences.filter(({ error }) => !error);
    const isTranscribed = spoken.length > 0 && spoken.every(({ heard }) => typeof heard === 'string');
    const counts = isTranscribed ? spoken.map(({ text, heard }) => wordErrors(text, heard)) : [];
    return {
        sentences: sentences.length,
        failedSentences: sentences.length - spoken.length,
        realTimeFactor: spoken.length
            ? sum(spoken.map((entry) => entry.synthesisMs)) / 1000 /
                sum(spoken.map((entry) => entry.audioSeconds))
            : null,
        wasmMemoryMB: wasmMemoryMB || null,
        wordErrorRate: isTranscribed
            ? sum(counts.map(({ errors }) => errors)) / sum(counts.map(({ words }) => words))
            : null,
    };
}

/** Why a model may not be offered. Empty if it passes. */
export function problemsOf(summary) {
    if (!summary.sentences) return ['no sentence was spoken'];
    return Object.entries(LIMITS).flatMap(([name, limit]) => {
        const value = summary[name];
        if (!Number.isFinite(value)) return [`${name} was not measured`];
        return value > limit ? [`${name} is ${value}, more than ${limit}`] : [];
    });
}
