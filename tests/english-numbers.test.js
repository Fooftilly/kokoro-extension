/** @jest-environment node */
import { readNumber } from '../english-numbers.js';

const spoken = (text) => {
    const { words, length, plural } = readNumber(text, 0);
    return words.join(' ') + (plural ? ' +s' : '') + '|' + text.slice(length);
};

describe('numbers as words (#213)', () => {
    test.each([
        ['0', 'zero|'], ['12', 'twelve|'], ['40', 'forty|'], ['101.', 'one hundred one|.'],
        ['1,234 people', 'one thousand two hundred thirty four| people'],
        ['10,000,000', 'ten million|'], ['20\u00a0000', 'twenty thousand|'],
        ['1000005', 'one million five|'], ['3500', 'three thousand five hundred|'],
        ['007', 'zero zero seven|'], ['1234567890123456', 'one two three four five six seven ' +
            'eight nine zero one two three four five six|'],
        // A comma that does not group thousands ends the number.
        ['12,34', 'twelve|,34'], ['1,2345', 'one|,2345'],
    ])('whole number %s', (text, expected) => { expect(spoken(text)).toBe(expected); });

    test.each([
        ['1984', 'nineteen eighty four|'], ['1900', 'nineteen hundred|'],
        ['1905', 'nineteen oh five|'], ['2000', 'two thousand|'], ['2005', 'two thousand five|'],
        ['2026', 'twenty twenty six|'], ['1066', 'one thousand sixty six|'],
        ['1990s', 'nineteen ninety +s|'], ["1990's.", 'nineteen ninety +s|.'],
        ["2026's best", 'twenty twenty six +s| best'], ["17.2's", 'seventeen point two +s|'], ['80s music', 'eighty +s| music'], ["'60s", 'sixty +s|'],
        ['1914-1918', 'nineteen fourteen to|1918'], ['1914–1918', 'nineteen fourteen to|1918'],
    ])('year %s', (text, expected) => { expect(spoken(text)).toBe(expected); });

    test.each([
        ['3.14.', 'three point one four|.'], ['2.0.1', 'two point zero point one|'],
        ['-5', 'minus five|'], ['30%', 'thirty percent|'], ['2.5 %', 'two point five percent|'],
        ['50 °F', 'fifty degrees fahrenheit|'], ['90° turn', 'ninety degrees| turn'],
        ['1st', 'first|'], ['22nd', 'twenty second|'], ['30th', 'thirtieth|'], ['100th', 'one hundredth|'],
        ['24/7', 'twenty four slash|7'], ['10-year', 'ten|year'], ['9.58s', 'nine point five eight|s'],
        ['3D', 'three|D'],
    ])('decimal, unit or joint %s', (text, expected) => { expect(spoken(text)).toBe(expected); });

    test.each([
        ['$1', 'one dollar|'], ['$5.50', 'five dollars and fifty cents|'], ['$0.50', 'fifty cents|'],
        ['£1.01', 'one pound and one penny|'], ['$5.00', 'five dollars|'], ['$0', 'zero dollars|'],
        ['$1,200.', 'one thousand two hundred dollars|.'], ['$2.5 million', 'two point five million dollars|'],
        ['€3bn', 'three billion euros|'], ['£3m', 'three million pounds|'], ['¥1', 'one yen|'],
        ['$1.255', 'one point two five five dollars|'], ['-$5', 'minus five dollars|'],
        ['$10-$20', 'ten dollars to|$20'], ['€5–€10', 'five euros to|€10'],
    ])('amount %s', (text, expected) => { expect(spoken(text)).toBe(expected); });

    test.each([
        ['10:30', 'ten thirty|'], ['5:05 pm', 'five oh five P M|'], ['9:00', "nine o'clock|"],
        ['14:00', 'fourteen hundred|'], ['9:00 a.m. on', 'nine A M|. on'], ['7pm', 'seven P M|'],
        ['9 a m', 'nine A M|'], ['10:30 p m.', 'ten thirty P M|.'], ['5 a month', 'five| a month'],
        ['10:30:15', 'ten thirty fifteen|'], ['12:75', 'twelve|:75'], ['30:10', 'thirty|:10'],
    ])('time %s', (text, expected) => { expect(spoken(text)).toBe(expected); });

    test.each(['', 'a', '-', '$', "'5'", "'60", '.5'])('no number at the start of %j', (text) => {
        expect(readNumber(text, 0)).toBeNull();
    });
});
