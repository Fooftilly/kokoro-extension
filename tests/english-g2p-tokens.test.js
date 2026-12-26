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

        test.each([
            ['5 × 4 ≥ 3', 'five times four at least three'],
            ['x < 5, x > -5, files > x', 'x less than five, x greater than minus five, files, x'],
            ['x², 5 m³, (5)², feet²', 'x squared, five m cubed, (five) squared, feet squared'],
            ['3½ files, ½ x, 5 ¾', 'three and a half files, half x, five and three quarters'],
            ['~5 files @ C#', 'about five files at c sharp'],
            ['files | {x} → «x»', 'files, (x), “x”'],
            ['±5°', 'plus or minus five degrees'],
            ['5 * 3, 5⁴, 5⁻³ and x^3', 'five times three, five to the power of four, ' +
                'five to the power of minus three and x to the power of three'],
            ['x <$5, x ~ $5, x < .5', 'x less than five dollars, x about five dollars, x less than zero point five'],
            ['x > ½, ⅓ files, 5⅔ files', 'x greater than half, a third files, five and two thirds files'],
            ['5¢, 5 ¥, <₹5', 'five cents, five yen, less than rupees five'],
            ['x⁴ + 5 ³', 'x to the power of four plus five cubed'],
        ])('reads the symbols of "%s" like "%s"', (text, words) => {
            const symbols = parseEnglishLexicon([
                'five F AY1 V', 'four F AO1 R', 'three TH R IY1', 'times T AY1 M Z', 'at AE1 T',
                'least L IY1 S T', 'x EH1 K S', 'files F AY1 L Z', 'less L EH1 S', 'than DH AE1 N',
                'greater G R EY1 T ER0', 'minus M AY1 N AH0 S', 'squared S K W EH1 R D', 'm EH1 M',
                'cubed K Y UW1 B D', 'and AH0 N D', 'a AH0', 'half HH AE1 F', 'quarters K W AO1 R T ER0 Z',
                'about AH0 B AW1 T', 'c S IY1', 'sharp SH AA1 R P', 'plus P L AH1 S', 'or AO1 R',
                'degrees D IH0 G R IY1 Z', 'feet F IY1 T',
                'to T UW1', 'the DH AH0', 'power P AW1 ER0', 'of AH1 V', 'dollars D AA1 L ER0 Z', 'zero Z IY1 R OW0',
                'point P OY1 N T', 'third TH ER1 D', 'two T UW1', 'thirds TH ER1 D Z', 'cents S EH1 N T S',
                'yen Y EH1 N', 'rupees R UW0 P IY1 Z',
            ].join('\n'));
            expect(phonemizeEnglish(text, symbols)).toBe(phonemizeEnglish(words, symbols));
        });

        test('a number with a word that the dictionary lacks fails closed', () => {
            expect(() => say('He left 6')).toThrow(/Unsupported English text at offset 8/);
            expect(() => say('COVID19')).toThrow(/Missing English pronunciation for "COVID"/);
            expect(() => say('He left #5')).toThrow(/Unsupported English text at offset 8/);
        });
    });

    test('other ways to write the same letters', () => {
        expect(ipa('hel\u00ADlo\uFE0F b\u2011books')).toBe(ipa('hello b-books'));
        expect(ipa('𝑎 vita\u200Bmin, \uFB06udents')).toBe(ipa('a vitamin, students'));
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

        test('known words, their punctuation and the chunks do not change', () => {
            const text = "He said the big books are the students' books.";
            expect(spell(text)).toBe(ipa(text));
            const options = { spellUnknownWords: true };
            expect(phonemizeEnglishChunks('Zvi left', dictionary, 12, options)).toEqual(['zˈi vˈi ˈaɪ', 'lˈɛft']);
        });

        test.each([
            ['Hello 😀, he said 👍🏽.', 'həlˈoʊ, hˈi sˈɛd.'],
            ['**Hello** then_left #', 'həlˈoʊ ðˈɛn lˈɛft'],
            ['Vitamin™ © books', 'vˈaɪtəmən bˈʊks'],
            ['He said the books.² Then² he left', 'hˈi sˈɛd ðə bˈʊks. ðˈɛn hˈi lˈɛft'],
            ['He² is³ left', 'hˈi ˈɪz lˈɛft'],
            ["The students'³ budget, O'Brien's³ and man's⁴ books",
                'ðə stˈudənts bˈʌʤɪt, oʊbɹˈaɪənz ənd mˈænz bˈʊks'],
            ["Man’s⁴ books, man’s² books", 'mˈænz bˈʊks, mˈænz bˈʊks'],
            ['The budget (he said)³ is² (US)² big', 'ðə bˈʌʤɪt (hˈi sˈɛd) ˈɪz (jˈu ˈɛs) bˈɪɡ'],
        ])('leaves out symbols without words: %s', (text, expected) => {
            expect(spell(text)).toBe(expected);
            expect(() => ipa(text)).toThrow(/Unsupported English text/);
        });

        test('letters and digits of other scripts are not left out', () => {
            expect(() => spell('He said 大阪.')).toThrow(/Unsupported English text at offset 8/);
            expect(() => spell('He left ٣.')).toThrow(/Unsupported English text at offset 8/);
            // Nothing would be left to read.
            expect(() => spell('😀 #')).toThrow(/Unsupported English text at offset 0/);
        });

        test('a sentence in another language is refused', () => {
            expect(() => spell('Danas idemo na zvezde i left.')).toThrow(/Missing English pronunciation for "Danas"/);
            // Many names are not another language, and neither are a few words in a long sentence.
            expect(spell('Zvi, Danas, Idemo and Zvezda left.')).toMatch(/lˈɛft\.$/);
            expect(spell('zvi and danas and idemo are the big books, he said and then he left.')).toMatch(/lˈɛft\.$/);
        });
    });

    describe('abbreviations, prefixes, the letter A and dashes', () => {
        const words = parseEnglishLexicon([
            'us AH1 S', 'un AH1 N', 'it IH1 T', 'who HH UW1', 'id IH1 D', 'uk Y UW2 K EY1', 'the DH AH0', 'met M EH1 T',
            'led L EH1 D', 'tell T EH1 L', 'now N AW1', 'he HH IY1', 'is IH1 Z', 'left L EH1 F T', 'and AE1 N D',
            're R EY1', 'do D UW1', 'mi M IY1', 'enter EH1 N T ER0', 'research R IY0 S ER1 CH', 'a AH0', 'grade G R EY1 D',
            'plan P L AE1 N', 'man M AE1 N', 'one W AH1 N', 'day D EY1', 'known N OW1 N', 'well W EH1 L',
            'nato N EY1 T OW0', 'ice AY1 S', 'minus M AY1 N AH0 S', 'five F AY1 V', 'at AE1 T', 'an AE1 N', "'s EH1 S",
        ].join('\n'));
        const spell = (text) => phonemizeEnglish(text, words, { spellUnknownWords: true });
        const [US, UN, WHO, IT] = ['jˈu ˈɛs', 'jˈu ˈɛn', 'dˈʌbəlju ˈeɪʧ ˈoʊ', 'ˈaɪ tˈi'];

        test.each([
            ['The US met.', `ðə ${US} mˈɛt.`],
            ['The UN met.', `ðə ${UN} mˈɛt.`],
            ['The WHO met.', `ðə ${WHO} mˈɛt.`],
            ['The IT man met.', `ðə ${IT} mˈæn mˈɛt.`],
            ['The US-led and UN-led plan.', `ðə ${US} lˈɛd ˈænd ${UN} lˈɛd plˈæn.`],
            ['The UK-US plan', `ðə jˌukˈeɪ ${US} plˈæn`],
            ['The UK US plan', `ðə jˌukˈeɪ ${US} plˈæn`],
            ['The US WTO plan', `ðə ${US} dˈʌbəlju tˈi ˈoʊ plˈæn`],
            // Beside an acronym that is a word.
            ['The US NATO plan', `ðə ${US} nˈeɪtoʊ plˈæn`],
            ['The NATO-US plan', `ðə nˈeɪtoʊ ${US} plˈæn`],
            ['The NATO US plan', `ðə nˈeɪtoʊ ${US} plˈæn`],
            ['The US ICE plan', `ðə ${US} ˈaɪs plˈæn`],
            ['The US-LEFT plan', `ðə ${US} lˈɛft plˈæn`],
            ['US', US],
            ['THE UN ID', `ðə ${UN} ˈaɪ dˈi`],
            ['A US-Zvi plan', `ə ${US} zˈi vˈi ˈaɪ plˈæn`],
            // The same letters as words.
            ['Who met us? It is he.', 'hˈu mˈɛt ˈʌs? ˈɪt ˈɪz hˈi.'],
            ['TELL US NOW', 'tˈɛl ˈʌs nˈaʊ'],
            ['He left: TELL US and he left', 'hˈi lˈɛft: tˈɛl ˈʌs ˈænd hˈi lˈɛft'],
            ['WHO MET US?', 'hˈu mˈɛt ˈʌs?'],
            ['TELL-US-NOW', 'tˈɛl ˈʌs nˈaʊ'],
        ])('capitals as letters or as a word: %s (#337)', (text, expected) => {
            expect(spell(text)).toBe(expected);
        });

        test.each([
            ['re-enter', 'ɹi ˈɛntɚ'],
            ['Re-enter', 'ɹi ˈɛntɚ'],
            ['re-zvi', 'ɹi zˈi vˈi ˈaɪ'],
            ['do re mi', 'dˈu ɹˈeɪ mˈi'],
            ['do-re-mi', 'dˈu ɹˈeɪ mˈi'],
            ['research', 'ɹisˈɚʧ'],
        ])('"re-" at the start of a word: %s (#338)', (text, expected) => {
            expect(spell(text)).toBe(expected);
        });

        test('a word with "re-" that has its own entry keeps it (#338)', () => {
            const own = new Map([...words, ['re-enter', 'EH1 N']]);
            expect(phonemizeEnglish('re-enter', own)).toBe('ˈɛn');
        });

        test.each([
            ['A grade-A man', 'ə ɡɹˈeɪd ˈeɪ mˈæn'],
            ['GRADE-A', 'ɡɹˈeɪd ˈeɪ'],
            ['Plan A met.', 'plˈæn ˈeɪ mˈɛt.'],
            ['He met plan A.', 'hˈi mˈɛt plˈæn ˈeɪ.'],
            ['Plan five, A and one', 'plˈæn fˈaɪv, ˈeɪ ˈænd wˈʌn'],
            // Before a mark, and before a number (#386).
            ['A. A. Mi met us.', 'ˈeɪ. ˈeɪ. mˈi mˈɛt ˈʌs.'],
            ['He met A. A. Mi.', 'hˈi mˈɛt ˈeɪ. ˈeɪ. mˈi.'],
            ['A, one and five', 'ˈeɪ, wˈʌn ˈænd fˈaɪv'],
            ['A5 is one', 'ˈeɪ fˈaɪv ˈɪz wˈʌn'],
            ['He met A 5.', 'hˈi mˈɛt ˈeɪ fˈaɪv.'],
            // The article.
            ['A 5 man plan', 'ə fˈaɪv mˈæn plˈæn'],
            ['A... man', 'ə... mˈæn'],
            ['A man left', 'ə mˈæn lˈɛft'],
            ['He left. A man met us.', 'hˈi lˈɛft. ə mˈæn mˈɛt ˈʌs.'],
            ['He left (A man met us).', 'hˈi lˈɛft (ə mˈæn mˈɛt ˈʌs).'],
            ['A Man and A Plan', 'ə mˈæn ˈænd ə plˈæn'],
            ['one-a-day', 'wˈʌn ə dˈeɪ'],
            ['ONE-A-DAY', 'wˈʌn ə dˈeɪ'],
        ])('the letter A or the article: %s (#339)', (text, expected) => {
            expect(spell(text)).toBe(expected);
        });

        test('"AT&T" has letters, and "at" is a word (#386)', () => {
            expect(spell('AT&T met us.')).toBe('ˈeɪ tˈi ˈænd tˈi mˈɛt ˈʌs.');
            expect(spell('MET US AT ONE')).toBe('mˈɛt ˈʌs ˈæt wˈʌn');
        });

        test.each([
            ['The Zvi A 1 met us.', 'ðə zˈi vˈi ˈaɪ ˈeɪ wˈʌn mˈɛt ˈʌs.'],
            ['He met Zvi A 1.', 'hˈi mˈɛt zˈi vˈi ˈaɪ ˈeɪ wˈʌn.'],
            ['Who Left A 1-Man Plan', 'hˈu lˈɛft ə wˈʌn mˈæn plˈæn'],
            ['Met A 5 Man Plan', 'mˈɛt ə fˈaɪv mˈæn plˈæn'],
            ['AT & T met us.', 'ˈeɪ tˈi ˈænd tˈi mˈɛt ˈʌs.'],
        ])('A before a separate number in a sentence or a title: %s (#386)', (text, expected) => {
            expect(spell(text)).toBe(expected);
        });

        test('letters for A before a number, an initial, or AT before &', () => {
            const more = new Map([...words, ...parseEnglishLexicon([
                'she SH IY1', 'drives D R AY1 V Z', 'audi AO1 D IY0', 'prints P R IH1 N T S', 'on AA1 N',
                'paper P EY1 P ER0', 'three TH R IY1', 'four F AO1 R', 'gate G EY1 T', 'twelve T W EH1 L V',
                'road R OW1 D', 'landed L AE1 N D AH0 D', 'near N IH1 R', 'milne M IH1 L N', 'wrote R OW1 T',
                'pooh P UW1', 'failed F EY1 L D', 'year Y IH1 R', 'by B AY1', 'rose R OW1 Z', 'q K Y UW1',
                'hundred HH AH1 N D R AH0 D', 'twenty T W EH1 N T IY0', 'good G UH1 D', 'at AE1 T', 't T IY1',
                'vitamin V AY1 T AH0 M AH0 N',
            ].join('\n'))]);
            const read = (text) => phonemizeEnglish(text, more, { spellUnknownWords: true });
            const cases = [
                // Text-processor.js writes "A4" as "A 4", and a number may follow the letter.
                ['She drives an Audi A3 and prints on A4 paper.', 'ʃˈi dɹˈaɪvz ˈæn ˈɔdi ˈeɪ θɹˈi ˈænd pɹˈɪnts ˈɑn ˈeɪ fˈɔɹ pˈeɪpɚ.'],
                ['She drives an Audi A 3 and prints on A 4 paper.', 'ʃˈi dɹˈaɪvz ˈæn ˈɔdi ˈeɪ θɹˈi ˈænd pɹˈɪnts ˈɑn ˈeɪ fˈɔɹ pˈeɪpɚ.'],
                ['The A 320 landed at gate A 12 near the A 1 road.', 'ðə ˈeɪ θɹˈi hˈʌndɹəd twˈɛnti lˈændəd ˈæt ɡˈeɪt ˈeɪ twˈɛlv nˈɪɹ ðə ˈeɪ wˈʌn ɹˈoʊd.'],
                // Initials, at the start of a sentence and after a word.
                ['A. A. Milne wrote Pooh.', 'ˈeɪ. ˈeɪ. mˈɪln ɹˈoʊt pˈu.'],
                ['by A. A. Milne wrote Pooh.', 'bˈaɪ ˈeɪ. ˈeɪ. mˈɪln ɹˈoʊt pˈu.'],
                // AT before & is the letters, not the word "at".
                ['AT&T rose.', 'ˈeɪ tˈi ˈænd tˈi ɹˈoʊz.'],
                // The article stays where no letter is meant.
                ['A 5-year plan failed.', 'ə fˈaɪv jˈɪɹ plˈæn fˈeɪld.'],
                ['A man left.', 'ə mˈæn lˈɛft.'],
                ['A Man and A Plan', 'ə mˈæn ˈænd ə plˈæn'],
                // A letter that stays as before: "Vitamin A", and "Q&A" beside "&".
                ['Vitamin A is good.', 'vˈaɪtəmən ˈeɪ ˈɪz ɡˈʊd.'],
                ['Q&A rose.', 'kjˈu ˈænd ˈeɪ ɹˈoʊz.'],
            ];
            for (const [text, expected] of cases) expect(read(text)).toBe(expected);
        });

        test.each(['--', '---', ' -- ', ' --- ', ' --', '-----'])('%j is a dash with a pause (#340)', (dash) => {
            expect(spell(`He left${dash}and met us.`)).toBe('hˈi lˈɛft— ˈænd mˈɛt ˈʌs.');
        });

        test('one hyphen in a word or before a number does not change (#340)', () => {
            expect(spell('Well-known -5')).toBe('wˈɛl nˈoʊn mˈaɪnəs fˈaɪv');
        });
    });

    describe('decimals without a zero (#424)', () => {
        const words = parseEnglishLexicon([
            'by B AY1', 'percent P ER0 S EH1 N T', 'hit HH IH1 T', 'this DH IH1 S', 'a AH0', 'rifle R AY1 F AH0 L', 'p P IY1',
            'from F R AH1 M', 'to T UW1', 'is IH1 Z', 'equals IY1 K W AH0 L Z', 'hitter HH IH1 T ER0', 'version V ER1 ZH AH0 N',
            'no N OW1', 'smith S M IH1 TH', 'the DH AH0', 'end EH1 N D', 'less L EH1 S', 'than DH AE1 N',
            'zero Z IY1 R OW0', 'point P OY1 N T', 'one W AH1 N', 'two T UW1', 'three TH R IY1', 'four F AO1 R', 'five F AY1 V',
            'six S IH1 K S', 'eight EY1 T', 'nine N AY1 N', 'fifty F IH1 F T IY0', 'hundred HH AH1 N D R AH0 D',
            'sixty S IH1 K S T IY0', 'ninety N AY1 N T IY0', 'cents S EH1 N T S', 'minus M AY1 N AH0 S',
            'plus P L AH1 S', 'or AO1 R', 'degrees D IH0 G R IY1 Z',
        ].join('\n'));
        const ZERO = phonemizeEnglish('0', words);

        test.each([
            ['by .3 percent', 'by 0.3 percent'],
            ['hit .300 this', 'hit 0.300 this'],
            ['a .22 rifle', 'a 0.22 rifle'],
            ['from .5 to .9', 'from 0.5 to 0.9'],
            ['-.5', '-0.5'],
            ['equals .01', 'equals 0.01'],
            ['p < .05', 'p < 0.05'],
            ['p=.01', 'p=0.01'],
            ['a ".300 hitter"', 'a "0.300 hitter"'],
            ['a “.300 hitter”', 'a “0.300 hitter”'],
            ['(.5)', '(0.5)'],
            ['.5%', '0.5%'],
            ['±.5', '±0.5'],
            ['.5', '0.5'],
            ['".300"', '"0.300"'],
        ])('%s', (text, withZero) => {
            expect(phonemizeEnglish(text, words)).toBe(phonemizeEnglish(withZero, words));
            expect(phonemizeEnglish(text, words)).toContain(ZERO);
        });

        test.each(['Version 2.1.1', '192.168.1.1', '3.14', 'No.5', '(Smith).5', '... 5', '...5', '“no.”.5', 'the end".5',
            '5%.3 the end', '5°.3', 'the end».3'])(
            '%s has no zero', (text) => expect(phonemizeEnglish(text, words)).not.toContain(ZERO));

        test('50 cents', () => {
            expect(phonemizeEnglish('$.50', words)).toBe(phonemizeEnglish('50 cents', words));
        });
    });

    describe('titles before a name (#385)', () => {
        const words = parseEnglishLexicon([
            'dr D R AY1 V', 'st S T R IY1 T', 'mr M IH1 S T ER0', 'gen JH EH1 N', 'doctor D AA1 K T ER0', 'saint S EY1 N T',
            'professor P R AH0 F EH1 S ER0', 'lieutenant L UW0 T EH1 N AH0 N T', 'colonel K ER1 N AH0 L',
            'general JH EH1 N ER0 AH0 L', 'king K IH1 NG', 'john JH AA1 N', 'main M EY1 N', 'mount M AW1 N T', 'elm EH1 L M',
            'ask AE1 S K', 'on AA1 N', 'he HH IY1', 'met M EH1 T', 'the DH AH0', 'end EH1 N D', 'second S EH1 K AH0 N D',
            'and AE1 N D', 'with W IH1 DH', 'monday M AH1 N D IY0', 'to T UW1', 'nobody N OW1 B AA2 D IY0', 'an AE1 N', 'a AH0', 'wall W AO1 L',
        ].join('\n'));
        const [DOCTOR, SAINT, KING, JOHN] = ['dˈɑktɚ', 'sˈeɪnt', 'kˈɪŋ', 'ʤˈɑn'];

        test.each([
            ['Dr. King met St. John.', `${DOCTOR} ${KING} mˈɛt ${SAINT} ${JOHN}.`],
            ['He met Prof. King and Mr. John.', `hˈi mˈɛt pɹəfˈɛsɚ ${KING} ˈænd mˈɪstɚ ${JOHN}.`],
            ['Lt. Col. King met Gen. John.', `lutˈɛnənt kˈɚnəl ${KING} mˈɛt ʤˈɛnɚəl ${JOHN}.`],
            ['Ask Dr. King. Ask Dr John.', `ˈæsk ${DOCTOR} ${KING}. ˈæsk ${DOCTOR} ${JOHN}.`],
            ['He met Mount St. John.', `hˈi mˈɛt mˈaʊnt ${SAINT} ${JOHN}.`],
            ['He met John Dr King and Mr St John.', `hˈi mˈɛt ${JOHN} ${DOCTOR} ${KING} ˈænd mˈɪstɚ ${SAINT} ${JOHN}.`],
            ['DR. KING MET ST. JOHN.', `${DOCTOR} ${KING} mˈɛt ${SAINT} ${JOHN}.`],
            ['He met John with Dr. King and with St. John.',
                `hˈi mˈɛt ${JOHN} wˈɪð ${DOCTOR} ${KING} ˈænd wˈɪð ${SAINT} ${JOHN}.`],
            ['On Monday Dr. King met St. John.', `ˈɑn mˈʌndi ${DOCTOR} ${KING} mˈɛt ${SAINT} ${JOHN}.`],
            ['On Monday St. John met King.', `ˈɑn mˈʌndi ${SAINT} ${JOHN} mˈɛt ${KING}.`],
            ['On Elm Main Dr. King met John.', `ˈɑn ˈɛlm mˈeɪn ${DOCTOR} ${KING} mˈɛt ${JOHN}.`],
            ['Dr. A. King met Dr. An John and Dr. He.', `${DOCTOR} ˈeɪ. ${KING} mˈɛt ${DOCTOR} ˈæn ${JOHN} ˈænd ${DOCTOR} hˈi.`],
            ['With Dr. An King he met the Dr. He.', `wˈɪð ${DOCTOR} ˈæn ${KING} hˈi mˈɛt ðə ${DOCTOR} hˈi.`],
            ['The Dr. He met John.', `ðə ${DOCTOR} hˈi mˈɛt ${JOHN}.`],
            ['The second St. John met King.', `ðə sˈɛkənd ${SAINT} ${JOHN} mˈɛt ${KING}.`],
            // Streets, and words that are no title.
            ['Main St. King met John.', `mˈeɪn stɹˈit. ${KING} mˈɛt ${JOHN}.`],
            ['The Wall St King met John.', `ðə wˈɔl stɹˈit ${KING} mˈɛt ${JOHN}.`],
            ['He met John with Main St. King met John.', `hˈi mˈɛt ${JOHN} wˈɪð mˈeɪn stɹˈit. ${KING} mˈɛt ${JOHN}.`],
            ['He met Elm Dr. Nobody met John.', `hˈi mˈɛt ˈɛlm dɹˈaɪv. nˈoʊbˌɑdi mˈɛt ${JOHN}.`],
            ['He met John on Main St.', `hˈi mˈɛt ${JOHN} ˈɑn mˈeɪn stɹˈit.`],
            ['On Main St. King met John.', `ˈɑn mˈeɪn stɹˈit. ${KING} mˈɛt ${JOHN}.`],
            ['Main St. He met John.', `mˈeɪn stɹˈit. hˈi mˈɛt ${JOHN}.`],
            ['On Elm Dr. The end.', 'ˈɑn ˈɛlm dɹˈaɪv. ðə ˈɛnd.'],
            ['On second St. King met John.', `ˈɑn sˈɛkənd stɹˈit. ${KING} mˈɛt ${JOHN}.`],
            ['Gen King met John.', `ʤˈɛn ${KING} mˈɛt ${JOHN}.`],
        ])('%s', (text, expected) => {
            expect(phonemizeEnglish(text, words)).toBe(expected);
        });
    });

    test('accents are left out, because the dictionary has none (#213)', () => {
        expect(ipa('Héllo')).toBe(ipa('Hello'));
        expect(ipa('he\u0301llo O’Brîen')).toBe(ipa("hello O'Brien"));
        expect(listUnsupportedEnglishWords('Łødz Straße', dictionary)).toEqual(['Lodz', 'Strasse']);
        expect(() => ipa('hello й')).toThrow(/Unsupported English text/);
    });
});
