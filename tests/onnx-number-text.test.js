/** @jest-environment jsdom */
import { parseEnglishLexicon, phonemizeEnglish } from '../english-g2p.js';
import { readNumber } from '../english-numbers.js';
import { processContent } from '../text-processor.js';

// text-processor.js changes the text before the ONNX voice reads its numbers.
const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

beforeAll(() => { window.DOMPurify = { sanitize: (html) => html }; });

test.each([
    ['9am', 'nine A M'], ['10:30am', 'ten thirty A M'], ['9:00 p.m.', 'nine P M'], ['9 AM', 'nine A M'],
    ["1990's", 'nineteen ninety'], ['$10-$20', 'ten dollars to twenty dollars'],
])('%s reaches the ONNX voice as "%s"', (text, expected) => {
    const [{ text: sent }] = processContent([{ type: 'text', content: `At ${text} we met.` }], segmenter).sentences;
    const words = [];
    for (let offset = 3, number; (number = readNumber(sent, offset)); offset += number.length) {
        words.push(...number.words);
    }
    expect(words.join(' ')).toBe(expected);
});

test('powers of numbers reach the ONNX voice, and the footnote of a year does not', () => {
    const words = ['ten T EH1 N', 'five F AY1 V', 'cubed K Y UW1 B D', 'squared S K W EH1 R D', 'plus P L AH1 S',
        'in IH0 N', 'nineteen N AY1 N T IY1 N', 'ninety N AY1 N T IY0', 'nine N AY1 N', 'now N AW1'];
    const dictionary = parseEnglishLexicon(words.join('\n'));
    const read = (text) => phonemizeEnglish(
        processContent([{ type: 'text', content: text }], segmenter, { latinOnly: true, keepWordHyphens: true })
            .sentences[0].text, dictionary, { spellUnknownWords: true });
    expect(read('10³ + 5² now')).toBe(read('ten cubed plus five squared now'));
    expect(read('In 1999² now')).toBe(read('In nineteen ninety nine now'));
});

test('a line of hyphens is not a sentence, and "--" stays in one (#340)', () => {
    const { sentences } = processContent(['-----', 'He left -- and came back.', '---']
        .map((content) => ({ type: 'text', content })), segmenter, { latinOnly: true, keepWordHyphens: true });
    expect(sentences.map(({ text }) => text)).toEqual(['He left -- and came back.']);
});
