/**
 * @jest-environment jsdom
 */
import { canHighlightWords, createWordHighlight } from '../word-highlight.js';

describe('the spoken word is marked in the player (#415)', () => {
    let frames;
    let marks;
    let audio;
    let sentence;
    const marked = () => marks.get('kokoro-word')?.range.toString();
    const at = (time) => {
        audio.currentTime = time;
        for (const frame of frames.splice(0)) frame();
        return marked();
    };
    const words = (text) => text.split(' ').map((word, start) => ({ word, start }));

    beforeEach(() => {
        frames = [];
        marks = new Map();
        global.CSS = { highlights: marks };
        global.Highlight = class { constructor(range) { this.range = range; } };
        global.requestAnimationFrame = (callback) => frames.push(callback);
        audio = Object.assign(new EventTarget(), { currentTime: 0, paused: false });
        const element = document.createElement('span');
        element.innerHTML = 'The <b>Dr. Sm</b>ith <a href="/x">pays</a> €5. ';
        sentence = { element, words: words('The Doctor Smith pays five euros .'), isComplete: true };
    });
    afterEach(() => {
        delete global.CSS;
        delete global.Highlight;
    });

    test('it follows the audio, also inside links and bold text', () => {
        const highlight = createWordHighlight(audio, () => sentence);
        expect(highlight.turn(true)).toBe(true);
        expect([0, 1, 2.5, 3, 5.5].map(at)).toEqual(['The', 'Dr.', 'Smith', 'pays', '€5.']);
        expect(at(1)).toBe('Dr.'); // back
        audio.paused = true;
        at(1);
        expect(frames).toHaveLength(0); // nothing to do while paused
        audio.paused = false;
        audio.dispatchEvent(new Event('playing'));
        expect(at(3)).toBe('pays');
        highlight.clear();
        expect(marked()).toBeUndefined();
    });

    test('more words can arrive, and another sentence starts anew', () => {
        const all = sentence.words;
        sentence = { ...sentence, words: all.slice(0, 2), isComplete: false };
        createWordHighlight(audio, () => sentence).turn(true);
        expect(at(3)).toBe('The');
        sentence = { ...sentence, words: all };
        expect(at(3)).toBe('pays');
        sentence = null; // the next one is not loaded yet
        expect(at(3)).toBeUndefined();
        const element = document.createElement('span');
        element.textContent = 'Next one.';
        sentence = { element, words: [], isComplete: true };
        expect(at(0)).toBeUndefined(); // no word times: only the sentence is marked
        sentence = { element, words: words('Next one .'), isComplete: true };
        expect(at(1)).toBe('one.');
    });

    test('off, it does nothing; in a browser that can\'t do it, it stays off', () => {
        const highlight = createWordHighlight(audio, () => sentence);
        audio.dispatchEvent(new Event('playing'));
        expect(frames).toHaveLength(0);
        highlight.turn(true);
        expect(at(0)).toBe('The');
        expect(highlight.turn(false)).toBe(false);
        expect(at(1)).toBeUndefined();
        expect(frames).toHaveLength(0);
        delete global.CSS.highlights;
        expect(canHighlightWords()).toBe(false);
        expect(highlight.turn(true)).toBe(false);
    });
});
