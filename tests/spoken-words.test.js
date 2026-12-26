import { placeAt, placeSpokenWords } from '../spoken-words.js';

/** "word" or "word word", spoken one second after each other. */
const heard = (text) => text.split(' ').map((word, start) => ({ word, start }));
const places = (text, spoken, options) => placeSpokenWords(text, heard(spoken), options)
    .map(({ start, from, to }) => `${start} ${text.slice(from, to)}`);

describe('the spoken words on the screen (#415)', () => {
    // What Kokoro-FastAPI 0.11.0 said for these texts.
    test.each([
        ["The price is $25.50, not €30, and Dr. Smith's 3 kg bag weighs 2.5% more than the U.S. average in 2024.",
            "The price is twenty-five dollars and fifty cents , not thirty euros , and Doctor Smith's three kg bag weighs two point five percent more than the U-S- average in twenty twenty-four .",
            ['0 The', '1 price', '2 is', '3 $25.50,', '9 not', '10 €30,', '13 and', '14 Dr.', "15 Smith's", '16 3', '17 kg',
                '18 bag', '19 weighs', '20 2.5%', '24 more', '25 than', '26 the', '27 U.S.', '28 average', '29 in', '30 2024.']],
        ['“Well-known” authors — e.g. J.K. Rowling — don’t write https://example.com/a or a@b.org at 10:30 a.m.',
            '" Well-known " authors — e-g. J-K. Rowling — don\'t write https example dot com slash a or a at b dot org at ten thirty a-m.',
            ['1 “Well-known”', '3 authors', '5 e.g.', '6 J.K.', '7 Rowling', '9 don’t', '10 write', '11 https://example.com/a',
                '17 or', '18 a@b.org', '23 at', '24 10:30', '26 a.m.']],
        ['x² + y² = z² holds.', 'x² plus y² equals z² holds .', ['0 x²', '1 +', '2 y²', '3 =', '4 z²', '5 holds.']],
        ["J'ai payé 12,50 € aujourd'hui, ¿no?", "J'ai payé 12,50 € aujourd'hui, ¿no?",
            ["0 J'ai", '1 payé', '2 12,50', "4 aujourd'hui,", '5 ¿no?']],
        ['Yes!', 'Yes !', ['0 Yes!']],
    ])('%s', (text, spoken, expected) => {
        expect(places(text, spoken)).toEqual(expected);
    });

    test('words that the voice joins or splits are marked together', () => {
        expect(places('It costs 5 € now.', 'It costs five euros and more now .'))
            .toEqual(['0 It', '1 costs', '2 5 €', '6 now.']);
    });

    test('a word that is not spoken has no place, and the last one stays', () => {
        const found = placeSpokenWords('Water [12] is wet.', heard('Water is wet .'));
        expect(found).toHaveLength(3);
        expect(placeAt(found, 0.9)).toBe(found[0]);
        expect(placeAt(found, 1)).toBe(found[1]);
        expect(placeAt(found, 99)).toBe(found[2]);
        expect(placeAt(found, -1)).toBeNull();
        expect(placeAt([], 1)).toBeNull();
    });

    test('nothing is marked if most of the sentence does not match', () => {
        expect(places('One two three four five six seven.', 'One completely different words were said here instead now .')).toEqual([]);
        expect(places('One two.', '. , !')).toEqual([]);
        expect(places('— …', 'One two')).toEqual([]);
        expect(places('word '.repeat(1001), 'word')).toEqual([]);
    });

    test('while more words arrive, the rest of the sentence is only not known yet', () => {
        const text = 'One two three four five six seven eight nine ten.';
        expect(places(text, 'One two three', { isComplete: false })).toEqual(['0 One', '1 two', '2 three']);
        expect(places(text, 'One two three')).toEqual([]);
    });
});
