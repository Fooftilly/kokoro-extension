/**
 * British pronunciations for the ONNX voice (#448). They come from the word list
 * gb_gold.json of misaki, which was made for the Kokoro model, and are kept in the notation
 * of CMUdict, so that numbers, letters and word forms work the same for both. The words
 * that are only in CMUdict, mostly names, get British sounds by rule.
 * docs/english-g2p-validation.md has the measurements.
 */
import {
    LETTER_NAMES, PHONES, loadCachedEnglishLexicon, readCachedDictionary,
} from './english-g2p.js';
import { formsOf } from './english-word-forms.js';
import { BRITISH_WORDS_PATH } from './model-catalog.js';

/** The sounds that a British word has, by the symbol of the model. */
const NAMES = Object.freeze({
    ...Object.fromEntries(Object.entries(PHONES).map(([name, symbol]) => [symbol, name])),
    ə: 'AH0', i: 'IY0',
});
const SOUND = /([ˈˌ]?)(ɪə|ʊə|[ɑɔɜɛiuə]ː|.)/gu;

/** "bˈɛtə" as "B EH1 T AH0", or null if it has a symbol that no word should have. */
function toPhones(symbols) {
    const phones = [];
    for (const [, stress, sound] of symbols.matchAll(SOUND)) {
        const name = NAMES[sound];
        if (!name) return null;
        phones.push(stress ? name.replace('0', '') + (stress === 'ˈ' ? 1 : 2) : name);
    }
    return phones.join(' ');
}

/** The vowels before an R that is not spoken: "car", "four", "square", "near", "cure". */
const BEFORE_SILENT_R = Object.freeze({
    AA: 'AAX', AO: 'AOX', OW: 'AOX', EH: 'EAX', AE: 'EAX', IH: 'IAX', IY: 'IAX', UH: 'UAX', UW: 'UAX',
});
const VOWELS = Object.freeze({
    AA: 'OHX', AE: 'AEX', AO: 'AOX', AW: 'AWX', AY: 'AYX', EY: 'EYX', IY: 'IYX', OW: 'OWX', OY: 'OYX', UW: 'UWX',
});
const isVowel = (phone) => /^[AEIOU]/.test(phone || '');

/** ER is a vowel with an R in one: "Burt", "Murray", "layer". */
function britishEr(stress, isBeforeVowel) {
    if (isBeforeVowel) return 'AH' + stress + ' R'; // the vowel of "hurry"
    return stress === '0' ? 'AH0' : 'ERX' + stress;
}

function britishVowel(name, stress, next, isBeforeSilentR) {
    if (isBeforeSilentR) {
        // "fire" and "power" end like "layer".
        return BEFORE_SILENT_R[name] ? BEFORE_SILENT_R[name] + stress : (VOWELS[name] || name) + stress + ' AH0';
    }
    if (name === 'IY' && stress === '0') return 'IY0';
    if (name === 'UH' && next === 'R') return 'UAX' + stress;
    // "long", "dog" and "lost" have the vowel of "lot".
    if (name === 'AO' && /^(?:S|F|TH|NG|G)$/.test(next)) return 'OHX' + stress;
    return (VOWELS[name] || name) + stress;
}

function britishSound(phone, index, phones) {
    const [, name, stress] = /^([A-Z]+)(\d?)$/.exec(phone);
    const next = phones[index + 1];
    if (name === 'R') return isVowel(next) ? 'R' : '';
    if (name === 'ER') return britishEr(stress, isVowel(next));
    if (!isVowel(name)) return phone;
    return britishVowel(name, stress, next, next === 'R' && !isVowel(phones[index + 2]));
}

/** The British sounds of a word of CMUdict: "K AA1 R T ER0" is "K AAX1 T AH0". */
function fromAmerican(american, word) {
    let phones = american.split(/\s+/).map(britishSound).filter(Boolean).join(' ');
    // Americans often say "Larry" like "Terry", and "Java" with the vowel of "lot".
    if (word.includes('arr')) phones = phones.replace(/\bEH(\d) R/, 'AEX$1 R');
    if (!word.includes('o')) phones = phones.replace(/\bOHX(?=\d)/g, 'AAX');
    // "Ian" and "Virginia" end like "Korea".
    return phones.replace(/\bIY0 AH0/g, 'IAX');
}

/** To compare two pronunciations: only the consonants and the stressed vowel, or without the stress. */
const outline = (phones) => phones.replace(/\bER[02]/g, 'R').replace(/\b[AEIOU][A-Z]+[02]? ?/g, '')
    .replace(/\bAO1/g, 'AA1').trim();
const withoutStress = (phones) => phones.replace(/\d/g, '');

/** "Vegas" and "Jared" are no forms of "Vega" and "jar": those would end in Z and in R D. */
const hasOtherEnding = (phones, form) => (/ S$/.test(phones) && / Z$/.test(form)) ||
    (/0 D$/.test(phones) && !/0 D$/.test(form));

/**
 * The British sounds of a word that only CMUdict has, by those of its base word. CMUdict
 * tells which base is meant: "denied" is from "deny", not from "deni". "Bowed" and "lived"
 * have the sound of the verb, not of "bow and arrow" and "live music".
 */
function fromBaseWord(word, american, british) {
    const phones = american.get(word);
    const byRule = fromAmerican(phones, word);
    const americanForms = new Map([...formsOf(word, american)].map((form) => [form.base, form.phones]));
    const forms = [...formsOf(word, british)]
        .filter(({ base }) => !hasOtherEnding(phones, americanForms.get(base) ?? phones));
    const agreeing = forms.filter(({ base }) => outline(americanForms.get(base) ?? '') === outline(phones));
    // "baile" is like "bail" in CMUdict, so for "bailed" the sound rules decide.
    const form = agreeing.find((each) => withoutStress(each.phones) === withoutStress(byRule)) ||
        agreeing[0] || forms[0];
    return form ? form.phones : byRule;
}

/**
 * Small words that misaki pronounces by their place in the sentence ("to" fits before vowels
 * too), and "zed", for which the list has "zee".
 */
const OWN_WORDS = Object.freeze({
    a: 'AH0', an: 'AH0 N', i: 'AYX2', the: 'DH AH0', to: 'T UH', Z: 'Z EH1 D', z: 'Z EH1 D',
});

/**
 * @param {string} data gb_gold.json: { "word": "sounds" or { DEFAULT: "sounds", VERB: ... } }
 * @param {Map<string, string>} american CMUdict
 * @returns {Map<string, string>}
 */
export function parseBritishLexicon(data, american) {
    const words = new Map();
    const verbs = new Map();
    // "polish" before "Polish"
    const entries = Object.entries(JSON.parse(data)).sort(([a], [b]) =>
        Number(a !== a.toLowerCase()) - Number(b !== b.toLowerCase()));
    for (const [written, sounds] of entries) {
        const phones = toPhones(typeof sounds === 'string' ? sounds : sounds.DEFAULT);
        const word = written.toLowerCase();
        if (phones && Object.hasOwn(LETTER_NAMES, written)) words.set(written, phones);
        if (phones && !words.has(word)) words.set(word, phones);
        const verb = sounds.VERB && toPhones(sounds.VERB);
        if (verb && !verbs.has(word)) verbs.set(word, verb);
    }
    if (Object.keys(LETTER_NAMES).some((letter) => !words.has(letter))) {
        throw new Error('British word list has no letter names');
    }
    for (const [word, phones] of Object.entries(OWN_WORDS)) words.set(word, phones);
    return addAmericanWords(words, new Map([...words, ...verbs]), american);
}

/** "nz" with the names of its letters. */
const spell = (word, letterNames) => [...word.toUpperCase()].map((letter) => letterNames[letter]).join(' ');

function addAmericanWords(british, britishVerbs, american) {
    const words = new Map(british);
    const letterNames = Object.fromEntries(Object.keys(LETTER_NAMES).map((letter) => [letter, british.get(letter)]));
    for (const [word, phones] of american) {
        if (british.has(word)) continue;
        // "nz" is "en zed".
        const isSpelled = word.length < 6 && withoutStress(phones) === withoutStress(spell(word, LETTER_NAMES));
        words.set(word, isSpelled ? spell(word, letterNames)
            : fromBaseWord(word, american, /(?:ed|ing)$/.test(word) ? britishVerbs : british));
    }
    return words;
}

/** The British words of an installed British voice, with CMUdict for the rest. */
export async function loadCachedBritishLexicon(voiceManifest, browserApi, cacheStorage, fetchImpl) {
    const asset = voiceManifest.assets.find(({ path }) => path === BRITISH_WORDS_PATH);
    const [american, contents] = await Promise.all([
        loadCachedEnglishLexicon(browserApi, cacheStorage, fetchImpl),
        readCachedDictionary(voiceManifest, asset, browserApi, cacheStorage, fetchImpl),
    ]);
    if (contents === null) {
        throw new Error('Selected ONNX voice is not installed; download it in the TTS model manager.');
    }
    return parseBritishLexicon(contents, american);
}
