/** Marks the word that is spoken now, inside the marked sentence of the player and the webpage (#415). */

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
 * @param {() => ({ element: Element, pageText?: string, words: { word: string, start: number }[], isComplete: boolean }|null)} spoken
 *     the sentence in the audio element, and the words of it that are known so far.
 *     `pageText` is how the webpage has the sentence, if it is marked there too.
 * @param {(place: { from: number, to: number }|null) => void} markOnPage gets the place in `pageText`
 */
export function createWordHighlight(audio, spoken, markOnPage = () => {}) {
    let isOn = false;
    let frame = 0;
    let known = null;
    let places = [];
    let shown = null;
    let pagePlaces = [];
    let shownOnPage = null;

    function show(place, pagePlace) {
        if (place !== shown) {
            shown = place;
            if (place) CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(rangeInText(known.element, place)));
            else CSS.highlights.delete(HIGHLIGHT_NAME);
        }
        if (pagePlace !== shownOnPage) {
            shownOnPage = pagePlace;
            markOnPage(pagePlace);
        }
    }

    function update() {
        const now = spoken();
        if (!now) {
            show(null, null);
            return;
        }
        const { element, pageText, words, isComplete } = now;
        // More words can arrive while the sentence plays.
        if (element !== known?.element || pageText !== known.pageText ||
            words.length !== known.count || isComplete !== known.isComplete) {
            known = { element, pageText, count: words.length, isComplete };
            places = placeSpokenWords(element.textContent, words, { isComplete });
            pagePlaces = pageText ? placeSpokenWords(pageText, words, { isComplete }) : [];
        }
        show(placeAt(places, audio.currentTime), placeAt(pagePlaces, audio.currentTime));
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
        if (isOn) show(null, null);
    }

    audio.addEventListener('playing', () => {
        shownOnPage = null; // The page marks nothing during a pause.
        start();
    });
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
