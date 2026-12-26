/** Marks the word that is spoken now, inside the marked sentence of the player (#415). */

import { placeAt, placeSpokenWords } from './spoken-words.js';

/** overlay.css knows the highlight by this name. */
const HIGHLIGHT_NAME = 'kokoro-word';

/** Marks text without a change of the document. */
export function canHighlightWords() {
    return typeof Highlight === 'function' && typeof CSS !== 'undefined' && Boolean(CSS.highlights);
}

function rangeInText(element, { from, to }) {
    const range = document.createRange();
    const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let start = 0;
    let isStarted = false;
    while (nodes.nextNode()) {
        const node = nodes.currentNode;
        const end = start + node.length;
        if (!isStarted && from < end) {
            range.setStart(node, from - start);
            isStarted = true;
        }
        if (to <= end) {
            range.setEnd(node, to - start);
            break;
        }
        start = end;
    }
    return range;
}

/**
 * @param {HTMLAudioElement} audio
 * @param {() => ({ element: Element, words: { word: string, start: number }[], isComplete: boolean }|null)} spoken
 *     the sentence in the audio element, and the words of it that are known so far
 */
export function createWordHighlight(audio, spoken) {
    let isOn = false;
    let frame = 0;
    let known = null;
    let places = [];
    let shown = null;

    function show(place) {
        if (place === shown) return;
        shown = place;
        if (place) CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(rangeInText(known.element, place)));
        else CSS.highlights.delete(HIGHLIGHT_NAME);
    }

    function update() {
        const now = spoken();
        if (!now) {
            show(null);
            return;
        }
        const { element, words, isComplete } = now;
        // More words can arrive while the sentence plays.
        if (element !== known?.element || words.length !== known.count || isComplete !== known.isComplete) {
            known = { element, count: words.length, isComplete };
            places = placeSpokenWords(element.textContent, words, { isComplete });
        }
        show(placeAt(places, audio.currentTime));
    }

    function step() {
        frame = 0;
        if (!isOn) return;
        update();
        if (!audio.paused) frame = requestAnimationFrame(step);
    }

    function start() {
        if (isOn && !frame) frame = requestAnimationFrame(step);
    }

    function clear() {
        if (isOn) show(null);
    }

    audio.addEventListener('playing', start);
    audio.addEventListener('seeked', start);

    return {
        clear,
        /** Returns whether it is on: old browsers can't do it. */
        turn(value) {
            if (isOn && !value) clear();
            isOn = value && canHighlightWords();
            start();
            return isOn;
        },
    };
}
