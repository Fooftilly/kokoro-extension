const { formOf, pronounceWordForm } = require('../english-word-forms.js');
const { listUnsupportedEnglishWords, parseEnglishLexicon, phonemizeEnglish } =
    require('../english-g2p.js');

// Real CMUdict entries.
const dictionary = parseEnglishLexicon(`
abide AH0 B AY1 D
abid AE1 B IH0 D
bus B AH1 S
button B AH1 T AH0 N
clank K L AE1 NG K
emotion IH0 M OW1 SH AH0 N
favorite F EY1 V ER0 IH0 T
flower F L AW1 ER0
full F UH1 L
funny F AH1 N IY0
hesitate HH EH1 Z AH0 T EY2 T
hil HH IH1 L
labor L EY1 B ER0
laborer L EY1 B ER0 ER0
made M EY1 D
manly M AE1 N L IY0
memorize M EH1 M ER0 AY2 Z
model M AA1 D AH0 L
modell M OW0 D EH1 L
or AO1 R
orderly AO1 R D ER0 L IY0
play P L EY1
radical R AE1 D AH0 K AH0 L
ray R EY1
ready R EH1 D IY0
scam S K AE1 M
simple S IH1 M P AH0 L
squiggle S K W IH1 G AH0 L
tall T AO1 L
trespass T R EH1 S P AE2 S
uniform Y UW1 N AH0 F AO2 R M
vomit V AA1 M AH0 T
x EH1 K S
`);

describe('regular forms of dictionary words (#213)', () => {
    test.each([
        ["button's", 'B AH1 T AH0 N Z', "-'s"],
        ['clanks', 'K L AE1 NG K S', '-s'],
        ['trespasses', 'T R EH1 S P AE2 S IH0 Z', '-s'],
        ['orderlies', 'AO1 R D ER0 L IY0 Z', '-s'],
        ['clanked', 'K L AE1 NG K T', '-ed'],
        ['vomited', 'V AA1 M AH0 T IH0 D', '-ed'],
        ['modelled', 'M AA1 D AH0 L D', '-ed'],
        ['hesitated', 'HH EH1 Z AH0 T EY2 T IH0 D', '-ed'],
        ['scamming', 'S K AE1 M IH0 NG', '-ing'],
        ['abiding', 'AH0 B AY1 D IH0 NG', '-ing'],
        ['buttoning', 'B AH1 T AH0 N IH0 NG', '-ing'],
        ['funnily', 'F AH1 N AH0 L IY0', '-ly'],
        ['radically', 'R AE1 D AH0 K L IY0', '-ly'],
        ['squiggly', 'S K W IH1 G L IY0', '-ly'],
        ['manliness', 'M AE1 N L IY0 N AH0 S', '-ness'],
        ['emotionless', 'IH0 M OW1 SH AH0 N L AH0 S', '-less'],
        ['unbutton', 'AH0 N B AH1 T AH0 N', 'un-'],
        ['labour', 'L EY1 B ER0', 'British spelling'],
        ['labourers', 'L EY1 B ER0 ER0 Z', '-s'],
        ['favourites', 'F EY1 V ER0 IH0 T S', '-s'],
        ['memorising', 'M EH1 M ER0 AY2 Z IH0 NG', '-ing'],
    ])('%s', (word, phones, rule) => {
        expect(formOf(word, dictionary)).toMatchObject({ rule, phones });
    });

    test.each(['hilly', 'flour', 'unabashed', 'zzgadgets', 'orly', 'fullest', 'ing', 's'])(
        '%s stays unknown', (word) => {
            expect(pronounceWordForm(word, dictionary)).toBeUndefined();
        });

    test('a word with a hyphen is read part by part, and a first letter by its name', () => {
        expect(phonemizeEnglish('Ready-made.', dictionary)).toBe('ɹˈɛdi mˈeɪd.');
        expect(phonemizeEnglish('X-rays', dictionary)).toBe('ˈɛks ɹˈeɪz');
        expect(listUnsupportedEnglishWords('ready-zzgadget play', dictionary))
            .toEqual(['ready-zzgadget']);
        expect(() => phonemizeEnglish('A ready-zzgadget.', dictionary))
            .toThrow('Missing English pronunciation');
    });

    test('a word that was split at the end of a line is read as one word (#213)', () => {
        expect(phonemizeEnglish('Mem-orising', dictionary)).toBe(phonemizeEnglish('Memorising', dictionary));
        expect(phonemizeEnglish('rea-dy', dictionary)).toBe(phonemizeEnglish('ready', dictionary));
        // The parts come first when the dictionary has them all.
        const own = new Map([...dictionary, ['re', 'R IY1'], ['sign', 'S AY1 N'], ['resign', 'R IH0 Z AY1 N']]);
        expect(phonemizeEnglish('re-sign', own)).toBe('ɹi sˈaɪn');
    });

    test('the entry of the dictionary wins over a rule', () => {
        const own = new Map([...dictionary, ['clanks', 'K L AA1 NG K S']]);
        expect(phonemizeEnglish('clanks', own)).toBe('klˈɑŋks');
    });
});
