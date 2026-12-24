/** @jest-environment node */
import {
    listUnsupportedEnglishWords, parseEnglishLexicon, phonemizeEnglish, phonemizeEnglishChunks,
} from '../english-g2p.js';

// Entries copied from the pinned CMUdict revision.
const dictionary = parseEnglishLexicon([
    "'em AH0 M", "'m AH0 M", 'm EH1 M', 's EH1 S', 'v V IY1', "'n AH0 N", "'s EH1 S", 'a AH0', 'an AH0 N', 'and AH0 N D', 'are AA1 R', 'as AE1 Z', 'big B IH1 G',
    'books B UH1 K S', 'budget B AH1 JH IH0 T', 'c S IY1', 't T IY1', 'good G UH1 D',
    'he HH IY1', 'hello HH AH0 L OW1', 'i AY1', 'is IH1 Z', 'left L EH1 F T', 'shirt SH ER1 T',
    "man's M AE1 N Z", 'many M EH1 N IY0', 'ms M IH1 Z', "o'brien OW0 B R AY1 AH0 N",
    'said S EH1 D', 'students S T UW1 D AH0 N T S', "students' S T UW1 D AH0 N T S",
    'the DH AH0', 'then DH EH1 N', 'us AH1 S', 'vitamin V AY1 T AH0 M AH0 N',
    'wait W EY1 T', 'what W AH1 T',
].join('\n'));
const ipa = (text) => phonemizeEnglish(text, dictionary);

describe('ONNX English G2P punctuation and letters', () => {
    test('straight double quotes keep word spacing (#256)', () => {
        const straight = ipa('He said "hello" then left.');
        expect(straight).toBe('hˈi sˈɛd "həlˈoʊ" ðˈɛn lˈɛft.');
        expect(straight.replace(/"/g, '')).toBe(
            ipa('He said “hello” then left.').replace(/[“”]/g, ''));
        expect(phonemizeEnglishChunks('He said "hello" then left.', dictionary)).toEqual([straight]);
        expect(ipa('"Hello," he said. "Wait."')).toBe('"həlˈoʊ," hˈi sˈɛd. "wˈeɪt."');
        // A sentence split can leave only the closing half of a quotation.
        expect(ipa('Hello" he said.')).toBe('həlˈoʊ" hˈi sˈɛd.');
    });

    test.each([
        ["He said 'hello' then left.", 'hˈi sˈɛd “həlˈoʊ” ðˈɛn lˈɛft.'],
        ['‘Hello,’ he said.', '“həlˈoʊ,” hˈi sˈɛd.'],
        ["He said ('hello') then left.", 'hˈi sˈɛd (“həlˈoʊ”) ðˈɛn lˈɛft.'],
        // Unpaired marks are silent rather than an error.
        ["'Hello then.", 'həlˈoʊ ðˈɛn.'],
        ["Hello then.'", 'həlˈoʊ ðˈɛn.'],
    ])('single quotation marks: %s (#271)', (text, expected) => {
        expect(ipa(text)).toBe(expected);
    });

    test('dictionary words may begin or end with an apostrophe (#271)', () => {
        expect(dictionary.has("students'")).toBe(true);
        expect(ipa("The students' books.")).toBe(ipa('The students books.'));
        expect(ipa("The students’ books.")).toBe(ipa('The students books.'));
        expect(ipa("He left 'em.")).toBe('hˈi lˈɛft əm.');
        expect(ipa("Books 'n' budget")).toBe('bˈʊks ən bˈʌʤɪt');
        expect(ipa("Man's O'Brien")).toBe('mˈænz oʊbɹˈaɪən');
        // Inside a quotation the same mark closes it.
        expect(ipa("'The students' left.")).toBe('“ðə stˈudənts” lˈɛft.');
    });

    test('ellipsis is punctuation (#271)', () => {
        expect(ipa('Wait… what?')).toBe('wˈeɪt… wˈʌt?');
    });

    test.each([
        ["The F B I 's budget.", 'ðə ˈɛf bˈi ˈaɪz bˈʌʤɪt.'],
        ["The I R S 's budget.", 'ðə ˈaɪ ˈɑɹ ˈɛsɪz bˈʌʤɪt.'],
    ])('possessive initialism: %s (#271)', (text, expected) => {
        expect(ipa(text)).toBe(expected);
    });

    test.each([
        ['Many A P Is are big.', 'mˈɛni ˈeɪ pˈi ˈaɪz ˈɑɹ bˈɪɡ.'],
        ['The L L Ms are big.', 'ðə ˈɛl ˈɛl ˈɛmz ˈɑɹ bˈɪɡ.'],
        ['The G P Us are big.', 'ðə ʤˈi pˈi jˈuz ˈɑɹ bˈɪɡ.'],
        ['Many U R Ls.', 'mˈɛni jˈu ˈɑɹ ˈɛlz.'],
        ['Many P Cs left.', 'mˈɛni pˈi sˈiz lˈɛft.'],
        ['Many C Ds left.', 'mˈɛni sˈi dˈiz lˈɛft.'],
        ['Many F A Qs.', 'mˈɛni ˈɛf ˈeɪ kjˈuz.'],
        ['Many G P Ss.', 'mˈɛni ʤˈi pˈi ˈɛsɪz.'],
        ['Many A Is are big.', 'mˈɛni ˈeɪ ˈaɪz ˈɑɹ bˈɪɡ.'],
    ])('plural initialism: %s (#272)', (text, expected) => {
        expect(ipa(text)).toBe(expected);
        expect(listUnsupportedEnglishWords(text, dictionary)).toEqual([]);
    });

    test.each([
        // An apostrophe after a plural: possessive (#271, #272), or closing a quotation.
        ["The M Ps' budget.", 'ðə ˈɛm pˈiz bˈʌʤɪt.'],
        ["The C E Os' budget.", 'ðə sˈi ˈi ˈoʊz bˈʌʤɪt.'],
        ["He said 'many P Cs' then.", 'hˈi sˈɛd “mˈɛni pˈi sˈiz” ðˈɛn.'],
        // A single quotation mark directly before the letters.
        ["Many 'P Cs' and 'C Ds' left.", 'mˈɛni “pˈi sˈiz” ənd “sˈi dˈiz” lˈɛft.'],
        ['‘M Ps are big,’ he said.', '“ˈɛm pˈiz ˈɑɹ bˈɪɡ,” hˈi sˈɛd.'],
        ["The 'S U Vs' are big.", 'ðə “ˈɛs jˈu vˈiz” ˈɑɹ bˈɪɡ.'],
        ["He said 'A P Is are big' then.", 'hˈi sˈɛd “ˈeɪ pˈi ˈaɪz ˈɑɹ bˈɪɡ” ðˈɛn.'],
        ["The 'F B I 's' budget.", 'ðə “ˈɛf bˈi ˈaɪz” bˈʌʤɪt.'],
        // "A" before one letter is the article.
        ['A T shirt is big.', 'ə tˈi ʃˈɚt ˈɪz bˈɪɡ.'],
        ["An A I 's budget.", 'ən ˈeɪ ˈaɪz bˈʌʤɪt.'],
        ['A B C is big.', 'ˈeɪ bˈi sˈi ˈɪz bˈɪɡ.'],
        // A title-case word after a single letter is not a plural.
        ['Vitamin C Is Good', 'vˈaɪtəmən sˈi ˈɪz ɡˈʊd'],
        ['Vitamin C Is the Budget', 'vˈaɪtəmən sˈi ˈɪz ðə bˈʌʤɪt'],
        ['Vitamin C Is a Budget', 'vˈaɪtəmən sˈi ˈɪz ə bˈʌʤɪt'],
        ["A man's", 'ə mˈænz'],
    ])('letters next to words: %s', (text, expected) => {
        expect(ipa(text)).toBe(expected);
    });

    describe('numbers and symbols (#213)', () => {
        const numbers = parseEnglishLexicon([
            'he HH IY1', 'and AH0 N D', 'files F AY1 L Z', 'five F AY1 V', 'four F AO1 R',
            'left L EH1 F T', 'minus M AY1 N AH0 S', 'nineteen N AY1 N T IY1 N', 'ninety N AY1 N T IY0',
            'three TH R IY1', 'x EH1 K S', 'q K Y UW1', 'e IY1',
        ].join('\n'));
        const say = (text) => phonemizeEnglish(text, numbers);

        test.each([
            ['He left (5).', 'hˈi lˈɛft (fˈaɪv).'],
            ['1994, 1990s', 'nˈaɪntˈin nˈaɪnti fˈɔɹ, nˈaɪntˈin nˈaɪntiz'],
            ['MP3 & X-5 files', 'ˈɛm pˈi θɹˈi ənd ˈɛks fˈaɪv fˈaɪlz'],
            ['-5', 'mˈaɪnəs fˈaɪv'],
            ['- He left', '— hˈi lˈɛft'],
            ["1990's files", 'nˈaɪntˈin nˈaɪntiz fˈaɪlz'],
            ['Q&A, Q&As, A&E', 'kjˈu ənd ˈeɪ, kjˈu ənd ˈeɪz, ˈeɪ ənd ˈi'],
            ['He left – 5 - 3 [4] • 5', 'hˈi lˈɛft— fˈaɪv— θɹˈi (fˈɔɹ), fˈaɪv'],
        ])('%s', (text, expected) => { expect(say(text)).toBe(expected); });

        test('a number with a word that the dictionary lacks fails closed', () => {
            expect(() => say('He left 6')).toThrow(/Unsupported English text at offset 8/);
            expect(() => say('COVID19')).toThrow(/Missing English pronunciation for "COVID"/);
            expect(() => say('He left #5')).toThrow(/Unsupported English text at offset 8/);
        });
    });

    test('unknown words and symbols still fail closed', () => {
        expect(() => ipa("The zzgadget's books.")).toThrow(/Missing English pronunciation/);
        expect(() => ipa("Many zzgadgets' books.")).toThrow(/Missing English pronunciation/);
        expect(() => ipa('hello 123')).toThrow(/Unsupported English text at offset 6/);
        expect(listUnsupportedEnglishWords("'zzgadget' 2 the zzwidgets' F B I 's", dictionary))
            .toEqual(['zzgadget', 'zzwidgets']);
    });

    describe('spellUnknownWords (#213)', () => {
        const spell = (text) => phonemizeEnglish(text, dictionary, { spellUnknownWords: true });

        test.each([
            ['Zvi said hello.', 'zˈi vˈi ˈaɪ sˈɛd həlˈoʊ.'],
            ["Zvi's books", 'zˈi vˈi ˈaɪz bˈʊks'],
            ["Many Zvis' books", 'mˈɛni zˈi vˈi ˈaɪ ˈɛs bˈʊks'],
            ['a big-zvi shirt', 'ə bˈɪɡ zˈi vˈi ˈaɪ ʃˈɚt'],
            ["O'Zvi left", 'ˈoʊ zˈi vˈi ˈaɪ lˈɛft'],
            ['ZVI, "zvi" (zvi)?', 'zˈi vˈi ˈaɪ, "zˈi vˈi ˈaɪ" (zˈi vˈi ˈaɪ)?'],
        ])('%s', (text, expected) => { expect(spell(text)).toBe(expected); });

        test('known words, symbols and the chunks do not change', () => {
            const text = "He said the big books are the students' books.";
            expect(spell(text)).toBe(ipa(text));
            expect(() => spell('Zvi #')).toThrow(/Unsupported English text at offset 4/);
            const options = { spellUnknownWords: true };
            expect(phonemizeEnglishChunks('Zvi left', dictionary, 12, options)).toEqual(['zˈi vˈi ˈaɪ', 'lˈɛft']);
        });

        test('a sentence in another language is refused', () => {
            expect(() => spell('Danas idemo na zvezde i left.')).toThrow(/Missing English pronunciation for "Danas"/);
            // Many names are not another language, and neither are a few words in a long sentence.
            expect(spell('Zvi, Danas, Idemo and Zvezda left.')).toMatch(/lˈɛft\.$/);
            expect(spell('zvi and danas and idemo are the big books, he said and then he left.')).toMatch(/lˈɛft\.$/);
        });
    });

    test('accents are left out, because the dictionary has none (#213)', () => {
        expect(ipa('Héllo')).toBe(ipa('Hello'));
        expect(ipa('he\u0301llo O’Brîen')).toBe(ipa("hello O'Brien"));
        expect(listUnsupportedEnglishWords('Łødz Straße', dictionary)).toEqual(['Lodz', 'Strasse']);
        expect(() => ipa('hello й')).toThrow(/Unsupported English text/);
    });
});
