/** Pauses that let a listener hear where a heading or a paragraph ends (#413). */

const PAUSES_MS = Object.freeze({
    short: Object.freeze({ block: 300, heading: 600 }),
    long: Object.freeze({ block: 600, heading: 1200 }),
});

/**
 * Milliseconds of silence after a sentence, at normal speed. None between two sentences
 * of one paragraph, and none after the last sentence: the caller knows what comes next.
 * @param {Array<{ blockIndex?: number, isHeading?: boolean }>} sentences
 * @param {number} index
 * @param {string} [setting] 'off', 'short' or 'long'
 */
export function pauseAfterSentence(sentences, index, setting) {
    const next = sentences[index + 1];
    if (!next || next.blockIndex === sentences[index].blockIndex) return 0;
    return pauseAfterBlock(sentences[index], setting);
}

/** The same for a sentence that is known to be the last one of its paragraph. */
export function pauseAfterBlock(sentence, setting) {
    const pauses = Object.hasOwn(PAUSES_MS, setting) ? PAUSES_MS[setting] : null;
    if (!pauses) return 0;
    return sentence?.isHeading ? pauses.heading : pauses.block;
}
