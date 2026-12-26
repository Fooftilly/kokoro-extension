/** @jest-environment node */
import { webcrypto } from 'node:crypto';
import { loadCachedBritishLexicon, parseBritishLexicon } from '../british-english-words.js';
import { parseEnglishLexicon, phonemizeEnglish } from '../english-g2p.js';
import { BRITISH_WORDS_PATH, dictionaryManifest, manifestForOnnxVoiceAsset } from '../model-catalog.js';
import { validateModelManifest } from '../model-data-store.js';

// Real entries of CMUdict and of misaki's gb_gold.json.
const american = parseEnglishLexicon(`
a AH0
bail B EY1 L
baile B EY1 L
bailed B EY1 L D
bee B IY1
better B EH1 T ER0
bought B AO1 T
bow B AW1
bowed B AW1 D
denied D IH0 N AY1 D
deny D IH0 N AY1
fire F AY1 ER0
guide G AY1 D
guiding G AY1 D IH0 NG
hwang HH W AE1 NG
jar JH AA1 R
jared JH EH1 R IH0 D
java JH AA1 V AH0
larry L EH1 R IY0
layer L EY1 ER0
layers L EY1 ER0 Z
live L AY1 V
lived L IH1 V D
loren L AO1 R AH0 N
marbury M AA1 R B EH0 R IY0
march M AA1 R CH
marche M AA1 R SH
marched M AA1 R CH T
murray M ER1 IY0
muir M Y UH1 R
nz EH1 N Z IY1
romania R OW0 M EY1 N IY0 AH0
scherr SH EH1 R
the DH AH0
vaughn V AO1 N
vega V EY1 G AH0
vegas V EY1 G AH0 S
voss V AO1 S
wirth W ER1 TH
yost Y OW1 S T
zook Z UW1 K
`);
const letters = Object.fromEntries(Object.entries({
    A: 'ˈA', B: 'bˈiː', C: 'sˈiː', D: 'dˈiː', E: 'ˈiː', F: 'ˈɛf', G: 'ʤˈiː', H: 'ˈAʧ', I: 'ˈI', J: 'ʤˈA',
    K: 'kˈA', L: 'ˈɛl', M: 'ˈɛm', N: 'ˈɛn', O: 'ˈQ', P: 'pˈiː', Q: 'kjˈuː', R: 'ˈɑː', S: 'ˈɛs', T: 'tˈiː',
    U: 'jˈuː', V: 'vˈiː', W: 'dˈʌbᵊljuː', X: 'ˈɛks', Y: 'wˈI', Z: 'zˈiː',
}));
const british = {
    ...letters, bail: 'bˈAl', baile: 'bˈIlA', bath: 'bˈɑːθ', better: 'bˈɛtə', car: 'kˈɑː', eu: 'ˌiːjˈuː', goat: 'ɡˈQt', happy: 'hˈapi', herself: 'həːsˈɛlf',
    bow: { DEFAULT: 'bˈQ', VERB: 'bˈW' }, deni: 'dˈɛniː', deny: 'dɪnˈI', guid: 'ɡˈɪd', guide: 'ɡˈId', jar: 'ʤˈɑː', live: { DEFAULT: 'lˈIv', VERB: 'lˈɪv' },
    Marche: 'mˈɑːkA', march: 'mˈɑːʧ', vega: 'vˈiːɡə', zed: 'zˈɛd',
    hot: 'hˈɒt', layer: 'lˈAə', near: 'nˌɪə', of: 'ɒv', Polish: 'pˈQlɪʃ', polish: 'pˈɒlɪʃ', possible: 'pˈɒsɪbᵊl', simple: 'sˈɪmpᵊl',
    square: 'skwˈɛː', store: 'stˈɔː', to: 'tuː', tour: 'tˈʊə', use: { DEFAULT: 'jˈuːz', NOUN: 'jˈuːs' }, voice: 'vˈYs',
    worst: 'wˈɜːst', woorst: 'wˈɜɜːst', "o'clock": 'əklˈɒk', 'cat-o\'-nine-tails': 'kˌatənˈIntˌAlz',
};
const words = parseBritishLexicon(JSON.stringify(british), american);
const say = (text) => phonemizeEnglish(text, words);

describe('British pronunciations for the ONNX voice (#448)', () => {
    test.each(['bath', 'better', 'car', 'eu', 'goat', 'happy', 'herself', 'hot', 'layer', 'near', 'polish', 'possible',
        'square', 'store', 'tour', 'voice', 'worst', "o'clock"])('%s has the sounds of the list', (word) => {
        expect(say(word)).toBe(british[word]);
    });

    test('the usual form of a word with several, and small words as inside a sentence', () => {
        expect(say('use the car to a bath of')).toBe('jˈuːz ðə kˈɑː tʊ ə bˈɑːθ ɒv');
    });

    test('a word with symbols that no word should have is left out', () => {
        expect(words.has('woorst')).toBe(false);
    });

    test.each([
        ['murray', 'mˈʌɹi'], ['larry', 'lˈaɹi'], ['voss', 'vˈɒs'], ['vaughn', 'vˈɔːn'], ['yost', 'jˈQst'],
        ['marbury', 'mˈɑːbɛɹi'], ['wirth', 'wˈɜːθ'], ['scherr', 'ʃˈɛː'], ['muir', 'mjˈʊə'], ['fire', 'fˈIə'],
        ['java', 'ʤˈɑːvə'], ['romania', 'ɹQmˈAnɪə'], ['loren', 'lˈɔːɹən'], ['hwang', 'hwˈaŋ'], ['zook', 'zˈuːk'],
    ])('%s, which is only in CMUdict, gets British sounds', (word, sounds) => {
        expect(say(word)).toBe(sounds);
    });

    test.each([
        ['layers, layering', 'lˈAəz, lˈAəɹɪŋ'], ['storing, squared', 'stˈɔːɹɪŋ, skwˈɛːd'],
        ['simply, possibly', 'sˈɪmpli, pˈɒsɪbli'], ["bathing car's", "bˈɑːθɪŋ kˈɑːz"],
    ])('word forms: %s', (text, sounds) => {
        expect(say(text)).toBe(sounds);
    });

    test.each([
        ['denied', 'dɪnˈId'], ['guiding', 'ɡˈIdɪŋ'], ['marched', 'mˈɑːʧt'], ['bailed', 'bˈAld'],
    ])('%s is from the base word that CMUdict means, not from the first in the list', (word, sounds) => {
        expect(say(word)).toBe(sounds);
    });

    test('"Vegas" and "Jared" are not read as forms of "Vega" and "jar"', () => {
        expect(say('Vegas Jared')).toBe('vˈAɡəs ʤˈɛɹɪd');
    });

    test('"bowed" and "lived" have the sound of the verb', () => {
        expect(say('bowed lived bow')).toBe('bˈWd lˈɪvd bˈQ');
    });

    test('Z is "zed", also in an abbreviation that CMUdict has as a word', () => {
        expect(say('N Z, NZ, Z Zs')).toBe('ˈɛn zˈɛd, ˈɛnzˈɛd, zˈɛd zˈɛdz');
        expect(phonemizeEnglish('N Z', american)).toBe('ˈɛn zˈi');
    });

    test('the American words stay as they are', () => {
        expect(phonemizeEnglish('better fire', american)).toBe('bˈɛtɚ fˈaɪɚ');
        expect(american.get('better')).toBe('B EH1 T ER0');
    });

    test('a list without letter names is refused', () => {
        expect(() => parseBritishLexicon('{"bath":"bˈɑːθ"}', american)).toThrow('no letter names');
    });
});

describe('the word list of a British voice', () => {
    const manifest = manifestForOnnxVoiceAsset('voices/bf_emma.bin');
    const browserApi = { runtime: { getURL: (path) => 'moz-extension://test/' + path } };
    const cacheWith = (find) => ({ open: async () => ({ match: async (key) => find(key) }) });

    test('comes from a fixed revision, and from nowhere else', () => {
        expect(manifest.assets.map(({ path }) => path)).toEqual(['voices/bf_emma.bin', BRITISH_WORDS_PATH]);
        expect(validateModelManifest(manifest)).toBe(522240 + 2838552);
        for (const url of [
            manifest.assets[1].url.replace('hexgrad', 'attacker'), manifest.assets[1].url.replace(/[a-f0-9]{40}/, 'main'),
            manifest.assets[1].url + '?x', manifest.assets[1].url.replace('https:', 'http:'),
        ]) {
            const other = { ...manifest, assets: [manifest.assets[0], { ...manifest.assets[1], url }] };
            expect(() => validateModelManifest(other)).toThrow('pinned official repository');
        }
    });

    test('has to be installed and undamaged', async () => {
        const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
        Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
        try {
            const load = (cache) => loadCachedBritishLexicon(manifest, browserApi, cache);
            await expect(load(cacheWith(() => undefined))).rejects.toThrow('not installed');
            const damaged = cacheWith((key) => {
                const asset = manifest.assets.find(({ path }) => key.endsWith(path)) ||
                    dictionaryManifest().assets[0];
                return new Response('{}', { headers: {
                    'x-kokoro-integrity': asset.integrity, 'x-kokoro-bytes': String(asset.bytes) } });
            });
            await expect(load(damaged)).rejects.toThrow('SHA-256');
        } finally {
            if (original) Object.defineProperty(globalThis, 'crypto', original);
            else delete globalThis.crypto;
        }
    });
});
