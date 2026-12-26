/**
 * Which word on the screen is spoken when (#415). The server returns the words that it
 * speaks, and those are not always the words of the text: "€25" is "twenty-five", "euros".
 */

/** More words than this in a row without a match are not shown as one place. */
const MAX_WORDS_TOGETHER = 4;
/** Limits the comparison, which takes the one times the other. */
const MAX_WORDS = 1000;

/** Letters and digits only, so that "U.S." and the server's "U-S-" are the same. */
function plain(word) {
    return word.normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/** Parts of the text between spaces and dashes that can be spoken. */
function wordsOnScreen(text) {
    return [...text.matchAll(/[^\s\u2013\u2014]+/gu)]
        .filter(([word]) => /[\p{L}\p{N}\p{Sc}%&+=@#]/u.test(word))
        .map(({ 0: word, index }) => ({ plain: plain(word), from: index, to: index + word.length }));
}

/** Pairs of equal words, as many as possible in the same order. */
function findPairs(shown, spoken) {
    const width = spoken.length + 1;
    const best = new Uint16Array((shown.length + 1) * width);
    const isPair = (i, j) => shown[i].plain !== '' && shown[i].plain === spoken[j].plain;
    for (let i = shown.length - 1; i >= 0; i--) {
        for (let j = spoken.length - 1; j >= 0; j--) {
            best[i * width + j] = isPair(i, j) ? best[(i + 1) * width + j + 1] + 1
                : Math.max(best[(i + 1) * width + j], best[i * width + j + 1]);
        }
    }
    const pairs = [];
    for (let i = 0, j = 0; i < shown.length && j < spoken.length;) {
        if (isPair(i, j)) pairs.push([i++, j++]);
        else if (best[(i + 1) * width + j] > best[i * width + j + 1]) i++;
        else j++;
    }
    return pairs;
}

/**
 * @param {string} text the sentence as it is shown
 * @param {{ word: string, start: number }[]} words what the voice says, with seconds
 * @param {{ isComplete?: boolean }} [options] false while more words can arrive
 * @returns {{ start: number, from: number, to: number }[]} the places in `text`, in order.
 *     Empty if too much of it does not match; then the sentence is the best that can be shown.
 */
export function placeSpokenWords(text, words, { isComplete = true } = {}) {
    const shown = wordsOnScreen(text);
    const spoken = words.map(({ word, start }) => ({ plain: plain(word), start }))
        .filter((word) => word.plain !== '');
    if (!shown.length || !spoken.length ||
        shown.length > MAX_WORDS || spoken.length > MAX_WORDS) return [];

    const places = [];
    let missing = 0;
    let [i, j] = [0, 0];
    const addBetween = (nextShown, nextSpoken) => {
        const count = nextShown - i;
        const heard = nextSpoken - j;
        if (count > 0 && count === heard) {
            for (let k = 0; k < count; k++) {
                places.push({ start: spoken[j + k].start, from: shown[i + k].from, to: shown[i + k].to });
            }
        } else if (count > 0 && heard > 0 && count <= MAX_WORDS_TOGETHER) {
            // "€25 now" and "twenty-five euros now": the voice is somewhere in these words.
            places.push({ start: spoken[j].start, from: shown[i].from, to: shown[nextShown - 1].to });
        } else {
            missing += count;
        }
    };
    for (const [nextShown, nextSpoken] of findPairs(shown, spoken)) {
        addBetween(nextShown, nextSpoken);
        const { from, to } = shown[nextShown];
        places.push({ start: spoken[nextSpoken].start, from, to });
        [i, j] = [nextShown + 1, nextSpoken + 1];
    }
    if (isComplete) addBetween(shown.length, spoken.length);
    const known = isComplete ? shown.length : i;
    return missing * 2 > known ? [] : places;
}

/** The place that is spoken at `time`, or null before the first one. */
export function placeAt(places, time) {
    let place = null;
    for (const next of places) {
        if (next.start > time) break;
        place = next;
    }
    return place;
}
