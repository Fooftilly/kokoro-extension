/** @jest-environment jsdom */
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
