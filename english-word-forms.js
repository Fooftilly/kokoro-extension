/**
 * Regular forms of dictionary words for the ONNX voice (#213): "hibernating" from
 * "hibernate", "labourers" from "laborer". Only rules that agree with the dictionary's
 * own entries are here; docs/english-g2p-validation.md has the measurements. A word that
 * no rule explains stays unknown, so nothing is guessed from its letters.
 */

/** Regular English plural/possessive ending for a CMU pronunciation. */
export function withSuffixS(phones) {
    const last = phones.split(/\s+/).pop();
    if (/^(?:S|Z|SH|ZH|CH|JH)$/.test(last)) return phones + ' IH0 Z';
    return phones + (/^(?:P|T|K|F|TH)$/.test(last) ? ' S' : ' Z');
}

function withSuffixEd(phones) {
    const last = phones.split(/\s+/).pop();
    if (/^[TD]$/.test(last)) return phones + ' IH0 D';
    return phones + (/^(?:P|K|F|TH|S|SH|CH)$/.test(last) ? ' T' : ' D');
}

function withSuffixLy(phones, word, base) {
    if (base.endsWith('y')) return phones.replace(/ IY0$/, ' AH0') + ' L IY0'; // happily
    if (/(?:ical|[^aeiou]le)$/.test(base) && !word.endsWith('lely')) {
        return phones.replace(/ (?:AH0|LAX) L$/, '') + ' L IY0'; // radically, simply
    }
    return phones.replace(/ L$/, '') + ' L IY0'; // one L sound in "fully"
}

/** In British speech, the R of "layer" is only heard before a vowel: "layering". */
function withSuffixIng(phones, word, base) {
    const isSilentR = /re?$/.test(base) && / (?:AH0|[A-Z]+X\d?)$/.test(phones);
    return phones + (isSilentR ? ' R' : '') + ' IH0 NG';
}

/** "scamm(ing)" is from "scam". A long word is tried without the double letter first. */
function doubled(stem) {
    if (!/([bdgklmnprtvz])\1$/.test(stem)) return [stem];
    const single = stem.slice(0, -1);
    return /[aeiouy][^aeiouy]+[aeiouy]/.test(stem) ? [single, stem] : [stem, single];
}
/** "abid(ing)" is from "abide", not from the name "Abid". */
const isShortSyllable = (stem) => /[^aeiou][aeiouy][bcdfghjklmnpqrstvz]$/.test(stem);

/** Endings, with the spellings that the base word can have, the likeliest first. */
const FORMS = [
    { ending: "'s", bases: (stem) => [stem], add: withSuffixS },
    {
        ending: 's',
        except: /(?:ss|us|is|')s?$/,
        bases: (stem) => [
            ...(stem.endsWith('ie') ? [stem.slice(0, -2) + 'y'] : []), stem,
            ...(/(?:s|x|z|ch|sh|o)e$/.test(stem) ? [stem.slice(0, -1)] : []),
        ],
        add: withSuffixS,
    },
    {
        ending: 'ed',
        bases: (stem) => [stem + 'e', ...doubled(stem),
            ...(stem.endsWith('i') ? [stem.slice(0, -1) + 'y'] : [])],
        add: withSuffixEd,
    },
    {
        ending: 'ing',
        bases: (stem) => (isShortSyllable(stem)
            ? [stem + 'e', stem] : [...doubled(stem), stem + 'e']),
        add: withSuffixIng,
    },
    {
        ending: 'ly',
        except: /^.{1,3}ly$/, // "hilly" is not from "hil"
        bases: (stem) => [
            ...(/[^aeiou]$/.test(stem) ? [stem + 'le'] : []),
            ...(stem.endsWith('ical') ? [stem.slice(0, -2)] : []), stem,
            ...(stem.endsWith('i') ? [stem.slice(0, -1) + 'y'] : []),
        ],
        add: withSuffixLy,
    },
    {
        ending: 'ness',
        bases: (stem) => [stem, ...(stem.endsWith('i') ? [stem.slice(0, -1) + 'y'] : [])],
        add: (phones) => phones + ' N AH0 S',
    },
    { ending: 'less', bases: (stem) => [stem], add: (phones) => phones + ' L AH0 S' },
];

/**
 * CMUdict has American spellings: "labour" is "labor", "memorise" is "memorize". The
 * part before "our" has to have a vowel, unlike in "flour" and "tour".
 */
function american(word) {
    return word.replace(/([aeiouy][^aeiou]+)our(?=$|a|e|i|l|s)/, '$1or')
        .replace(/([^aeiou])is(e[drs]?|ers|ing|ation|ations)$/, '$1iz$2');
}

function find(word, dictionary) {
    return word.length < 3 ? undefined : dictionary.get(word) ?? dictionary.get(american(word));
}

/**
 * The rules that explain a word, each with the base word and the pronunciation it gives,
 * the likeliest first.
 * @param {string} word in lower case, without a hyphen
 * @param {Map<string, string>} dictionary
 */
export function* formsOf(word, dictionary) {
    const spelled = dictionary.get(american(word));
    if (spelled) yield { rule: 'British spelling', base: american(word), phones: spelled };
    for (const { ending, except, bases, add } of FORMS) {
        if (!word.endsWith(ending) || except?.test(word)) continue;
        for (const base of bases(word.slice(0, -ending.length))) {
            const phones = find(base, dictionary);
            if (phones) yield { rule: '-' + ending, base, phones: add(phones, word, base) };
        }
    }
    // "unbutton", but not "union" or "uniform"
    const phones = /^un(?!i)/.test(word) && find(word.slice(2), dictionary);
    if (phones) yield { rule: 'un-', base: word.slice(2), phones: 'AH0 N ' + phones };
}

/** The likeliest rule that explains a word, or undefined. */
export function formOf(word, dictionary) {
    return formsOf(word, dictionary).next().value;
}

export function pronounceWordForm(word, dictionary) {
    return formOf(word, dictionary)?.phones;
}
