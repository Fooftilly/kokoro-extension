// Original, strict English grapheme-to-phoneme frontend for Kokoro ONNX.
// Pronunciations are separately downloaded CMUdict data; see data/CMUDICT_LICENSE.
// No copied third-party phonemizer or executable WASM implementation.
import { tokenizePhonemes, MAX_PHONEMES } from './phoneme-tokenizer.js';
import { dictionaryManifest } from './model-catalog.js';
import { ModelDataStore } from './model-data-store.js';
import { readNumber } from './english-numbers.js';
import { pronounceWordForm, withSuffixS } from './english-word-forms.js';

export const PHONES = Object.freeze({
    AA: 'ɑ', AE: 'æ', AH: 'ʌ', AO: 'ɔ', AW: 'aʊ', AY: 'aɪ',
    B: 'b', CH: 'ʧ', D: 'd', DH: 'ð', EH: 'ɛ', ER: 'ɚ', EY: 'eɪ',
    F: 'f', G: 'ɡ', HH: 'h', IH: 'ɪ', IY: 'i', JH: 'ʤ', K: 'k',
    L: 'l', M: 'm', N: 'n', NG: 'ŋ', OW: 'oʊ', OY: 'ɔɪ',
    P: 'p', R: 'ɹ', S: 's', SH: 'ʃ', T: 't', TH: 'θ',
    UH: 'ʊ', UW: 'u', V: 'v', W: 'w', Y: 'j', Z: 'z', ZH: 'ʒ',
    // Not from CMUdict: the vowels that british-english-words.js has another symbol for.
    AAX: 'ɑː', AEX: 'a', AOX: 'ɔː', AWX: 'W', AYX: 'I', EAX: 'ɛː', ERX: 'ɜː', EYX: 'A',
    IAX: 'ɪə', IYX: 'iː', LAX: 'ᵊ', OHX: 'ɒ', OWX: 'Q', OYX: 'Y', UAX: 'ʊə', UHX: 'əː', UWX: 'uː',
});
const VALID_WORD = /^'?[a-z]+(?:['-][a-z]+)*'?$/;
const WORD = /[a-z]+(?:['-][a-z]+)*/iy;
const INITIALISM = /[A-Z](?:\s+[A-Z])*\s+[A-Z]s?(?!'?[A-Za-z]|-)/y;
const CLOSING = '.,!?;:)”—…';
const OPENING = '(“';
/** Marks that Kokoro does not know, but that sound like one that it knows. */
const SAME_MARKS = Object.freeze({
    '[': '(', ']': ')', '{': '(', '}': ')', '«': '“', '»': '”', '–': '—',
    '•': ',', '·': ',', '◦': ',', '▪': ',', '■': ',', '●': ',', '|': ',', '→': ',', '>': ',',
});
const FRACTION_WORDS = Object.freeze({
    '½': 'a half', '⅓': 'a third', '⅔': 'two thirds', '¼': 'a quarter', '¾': 'three quarters',
    '⅕': 'a fifth', '⅖': 'two fifths', '⅗': 'three fifths', '⅘': 'four fifths', '⅙': 'a sixth', '⅚': 'five sixths',
    '⅐': 'a seventh', '⅛': 'an eighth', '⅜': 'three eighths', '⅝': 'five eighths', '⅞': 'seven eighths',
    '⅑': 'a ninth', '⅒': 'a tenth',
});
const SYMBOL_WORDS = Object.freeze({
    '&': 'and', '+': 'plus', '=': 'equals', '%': 'percent', '/': 'slash', '−': 'minus',
    '@': 'at', '°': 'degrees', '§': 'section', '$': 'dollars', '€': 'euros', '£': 'pounds',
    '±': 'plus or minus', '×': 'times', '÷': 'divided by', '√': 'square root of', '∞': 'infinity',
    '≈': 'about', '≠': 'not equal to', '≤': 'at most', '≥': 'at least',
    '¢': 'cents', '¥': 'yen', '₹': 'rupees', '₽': 'rubles', ...FRACTION_WORDS, '½': 'half',
});
const AMOUNT = /^\s?[-−]?\p{Sc}?[\d½⅓⅔¼¾⅛]/u;
// After any other word or remark in brackets ("is²", "(WHO)²"), or after a year,
// it is the number of a footnote.
const POWER_BASE = /(?:^|[^a-z'])(?:[a-z]|[cdkm]m|ft|mi)$|(?<!(?:^|\D)(?:1\d|20)\d\d\s?)(?<=\d\s?)$|\((?:\d+|[a-z])\)$|(?:meters|feet)$/i;
/** Words for a symbol only after the first pattern and before the second one. */
const SYMBOL_WORDS_IN_PLACE = Object.freeze({
    // Elsewhere they are part of a menu path ("File > Open") or of code.
    '<': [/$/, AMOUNT, 'less than'],
    '>': [/$/, AMOUNT, 'greater than'],
    '~': [/$/, AMOUNT, 'about'],
    '*': [/\d\s?$/, /^\s?\d/, 'times'],
    '^': [/[a-z\d)]$/i, /^[-−]?\d/, 'to the power of'],
    '#': [/(?:^|[^a-z])[a-g]$/i, /^(?![a-z\d])/i, 'sharp'],
    '²': [POWER_BASE, /^/, 'squared'],
    '³': [POWER_BASE, /^/, 'cubed'],
    ...Object.fromEntries(Object.entries(FRACTION_WORDS).map(([sign, words]) =>
        [sign, [/\d\s?$/, /^/, 'and ' + words]])),
});

// Letter names, kept apart from the dictionary: there "a" is the article and
// "Ms", "Is" and "Us" are words.
export const LETTER_NAMES = Object.freeze({
    A: 'EY1', B: 'B IY1', C: 'S IY1', D: 'D IY1', E: 'IY1', F: 'EH1 F',
    G: 'JH IY1', H: 'EY1 CH', I: 'AY1', J: 'JH EY1', K: 'K EY1', L: 'EH1 L',
    M: 'EH1 M', N: 'EH1 N', O: 'OW1', P: 'P IY1', Q: 'K Y UW1', R: 'AA1 R',
    S: 'EH1 S', T: 'T IY1', U: 'Y UW1', V: 'V IY1',
    W: 'D AH1 B AH0 L Y UW0', X: 'EH1 K S', Y: 'W AY1', Z: 'Z IY1',
});

/** The British word list has letter names of its own ("zed"), under the capital letters. */
const letterName = (letter, dictionary) => dictionary.get(letter) || LETTER_NAMES[letter];

/** Abbreviations that the dictionary has only as another word ("un", "id") or with a wrong letter ("gdp"). */
const SPELLED = new Set(['AI', 'ALS', 'CT', 'ER', 'EV', 'GDP', 'GPS', 'ID', 'NGO', 'SOS', 'UN']);
/** The same, but among other words in capitals ("TELL US NOW") they are that word. */
const SPELLED_UNLESS_CAPITALS = new Set(['IT', 'LA', 'LED', 'UPS', 'US', 'WHO']);
// "re" alone is the note in "do re mi".
const PREFIX_RE = 'R IY0';

export function parseEnglishLexicon(data) {
    if (typeof data !== 'string' || !data) throw new TypeError('Pronunciation data required');
    const dictionary = new Map();
    for (const entry of data.split(/\r?\n/)) {
        if (!entry || entry.startsWith(';;;')) continue;
        const boundary = entry.search(/\s/);
        if (boundary < 1) continue;
        const word = entry.slice(0, boundary).toLowerCase();
        // Choose primary entries only; (2), (3) variants need POS context.
        if (!VALID_WORD.test(word) || dictionary.has(word)) continue;
        const phones = entry.slice(boundary).split('#', 1)[0].trim();
        if (phones) dictionary.set(word, phones);
    }
    if (dictionary.size === 0) throw new Error('Pronunciation dictionary is empty');
    return dictionary;
}

function toIpa(phones, word) {
    let result = '';
    for (const phone of phones.split(/\s+/)) {
        const parsed = /^([A-Z]+)([012]?)$/.exec(phone);
        const mapped = parsed && PHONES[parsed[1]];
        if (!mapped) throw new RangeError('Unknown CMU pronunciation for ' + word + ': ' + phone);
        const vowel = parsed[1] === 'AH' && parsed[2] === '0' ? 'ə' : mapped;
        result += (parsed[2] === '1' ? 'ˈ' : parsed[2] === '2' ? 'ˌ' : '') + vowel;
    }
    return result;
}

/** Stable disclosure: ONNX English is CMUdict-gated; broader G2P is not claimed. */
export const ONNX_ENGLISH_G2P_DISCLOSURE_NEEDLE =
    'dictionary-gated English; OOV fails closed; broader G2P not measured';

/**
 * Honest capability disclosure for ONNX English text synthesis.
 * Broader long-form G2P is explicitly not measured.
 */
export function discloseOnnxEnglishG2pLimits() {
    return {
        dictionaryGatedEnglish: true,
        broaderG2pMeasured: false,
        oovFailsClosed: true,
        disclosureNeedle: ONNX_ENGLISH_G2P_DISCLOSURE_NEEDLE,
    };
}

/**
 * Spelled initialism at `offset` ("F B I", "L L Ms"), the shape that
 * text-processor.js produces. Returns its text, or '' if there is none.
 */
function matchInitialism(input, offset) {
    INITIALISM.lastIndex = offset;
    const run = INITIALISM.exec(input)?.[0] || '';
    const rest = input.slice(offset + run.length);
    // "Vitamin C Is Good", "Vitamin C Is the Answer": a title-case word after
    // one letter is not a plural.
    if (/^[A-Z]\s+(?:As|Is|Ms|Us)$/.test(run) &&
        /^\s+(?:[A-Z]|(?:an?|the)\b)/.test(rest)) return '';
    // "A T shirt": the article, unlike "A I 's".
    if (/^A\s+[A-Z]$/.test(run) && !/^\s's\b/.test(rest)) return '';
    return run;
}

// Each read* helper below tries one kind of token at scan.offset. On a match it
// appends to scan.tokens, moves the offset past it and returns true.

/** Whether the character at the offset has a boundary before it. */
function startsToken(scan) {
    return /[\s("“'—^]/.test(scan.input[scan.offset - 1] || ' ');
}

function readInitialism(scan, dictionary) {
    // An apostrophe before the letters is part of a word only after a letter.
    if (/(?:[a-z-]|[a-z]')$/i.test(
        scan.input.slice(Math.max(0, scan.offset - 2), scan.offset))) return false;
    const run = matchInitialism(scan.input, scan.offset);
    if (!run) return false;
    for (const letter of run.split(/\s+/)) {
        const name = letterName(letter[0], dictionary);
        scan.tokens.push({ type: 'word', text: letter,
            phones: letter.length > 1 ? withSuffixS(name) : name });
    }
    scan.offset += run.length;
    return true;
}

/** "F B I 's": the dictionary entry for 's is the letter name, so add the sound. */
function readDetachedPossessive(scan) {
    const previous = scan.tokens[scan.tokens.length - 1];
    const rest = scan.input.slice(scan.offset - 1, scan.offset + 4);
    // Lowercase only: "'S U Vs'" is a quoted initialism. Inside a quotation the
    // closing mark may follow, as in "'F B I 's'".
    const isPossessive = /^\s's(?!['a-z]|-[a-z])/.test(rest) ||
        (scan.singleOpen && /^\s's'(?![a-z])/.test(rest));
    if (!previous?.phones || !isPossessive) return false;
    previous.phones = withSuffixS(previous.phones);
    scan.offset += 2;
    return true;
}

/** "'em", "'til", and "rock 'n' roll", but not a quoted 'round'. */
function readElidedWord(scan, dictionary) {
    if (scan.input[scan.offset] !== "'" || !startsToken(scan) ||
        matchInitialism(scan.input, scan.offset + 1)) return false;
    WORD.lastIndex = scan.offset + 1;
    const word = WORD.exec(scan.input)?.[0];
    if (!word) return false;
    const end = scan.offset + 1 + word.length;
    const joined = /^'n'(?=\s)/i.test(scan.input.slice(scan.offset, scan.offset + 4));
    const phones = dictionary.get("'" + word.toLowerCase());
    if (!phones || (scan.input[end] === "'" && !joined)) return false;
    scan.tokens.push({ type: 'word', text: "'" + word, phones });
    scan.offset = joined ? end + 1 : end;
    return true;
}

/** Read as words, also in a text that is not in capitals. */
const WORD_ACRONYMS = new Set(['AIDS', 'ICE', 'NASA', 'NASDAQ', 'NATO', 'OPEC', 'UNESCO', 'UNICEF']);

const letterTokens = (letters, dictionary) => [...letters.toUpperCase()].map((letter) => (
    { type: 'word', text: letter, phones: letterName(letter, dictionary) }));

/** Whether a word is an ordinary one in capitals, and not one that is read as letters ("EU", "WTO"). */
function isShouted(word, dictionary) {
    if (!/^[A-Z]{2,}$/.test(word) || SPELLED.has(word) || SPELLED_UNLESS_CAPITALS.has(word) ||
        WORD_ACRONYMS.has(word)) return false;
    const names = [...word].map((letter) => letterName(letter, dictionary)).join(' ');
    const phones = dictionary.get(word.toLowerCase());
    return phones !== undefined && phones.replace(/\d/g, '') !== names.replace(/\d/g, '');
}

/** Whether the word from `start` to `end` is part of a text in capitals ("TELL US NOW"). */
function isInCapitals({ input }, start, end, dictionary) {
    const word = input.slice(start, end);
    if (/[a-z]/.test(word)) return false;
    const before = /([a-z]+)\s+$/i.exec(input.slice(Math.max(0, start - 40), start))?.[1];
    const after = /^\s+([a-z]+)/i.exec(input.slice(end, end + 40))?.[1];
    const parts = word.split('-');
    // The pronoun follows a verb ("TELL US"), so what follows "US" says nothing ("US SWAT teams").
    const near = parts.includes('US') ? [before, ...parts.slice(0, parts.indexOf('US'))] : [before, after, ...parts];
    const words = /[a-z]/.test(input) ? near : input.split(/[^A-Z]+/);
    return words.some((other) => other && isShouted(other, dictionary));
}

/** The letters of "US" or "UN" as tokens, or null for any other word. */
function abbreviationTokens(word, inCapitals, dictionary) {
    return SPELLED.has(word) || (SPELLED_UNLESS_CAPITALS.has(word) && !inCapitals)
        ? letterTokens(word, dictionary) : null;
}

/** Pronunciations of the parts of "ready-made", "US-led" or "X-ray", or null if one is unknown. */
function hyphenParts(word, inCapitals, dictionary) {
    const parts = word.split('-').flatMap((part, index, { length }) => {
        // "X-ray" and "grade-A", but not "one-a-day".
        const isLetter = part.length === 1 && (index === 0 || (/[A-Z]/.test(part) &&
            (index === length - 1 || /[a-z]/.test(word))));
        const key = part.toLowerCase();
        return abbreviationTokens(part, inCapitals, dictionary) || { type: 'word', text: part,
            phones: (isLetter && letterName(part.toUpperCase(), dictionary)) ||
                (index === 0 && key === 're' && PREFIX_RE) ||
                dictionary.get(key) || pronounceWordForm(key, dictionary) };
    });
    return word.includes('-') && parts.every(({ phones }) => phones) ? parts : null;
}

/** Adds the words, or nothing if one of them is not in the dictionary. */
function pushKnownWords(scan, words, dictionary) {
    const tokens = words.map(word => ({ type: 'word', text: word,
        phones: LETTER_NAMES[word] ? letterName(word, dictionary) : dictionary.get(word) }));
    if (!tokens.every(({ phones }) => phones)) return null;
    scan.tokens.push(...tokens);
    return tokens;
}

/** "1,234", "$5.50", "10:30 pm", "1990s", and the letters of "MP3". */
function readNumberOrCode(scan, dictionary) {
    const rest = scan.input.slice(scan.offset, scan.offset + 4);
    const letters = startsToken(scan) && /^([A-Z]{1,3})-?\d/.exec(rest)?.[1];
    if (letters) {
        if (!pushKnownWords(scan, [...letters], dictionary)) return false;
        scan.offset += letters.length + (rest[letters.length] === '-' ? 1 : 0);
        return true;
    }
    const number = /^[-−'\d$€£¥]/.test(rest) && readNumber(scan.input, scan.offset);
    // A hyphen inside "a-5" is not a minus sign.
    if (!number || (/^[-−]/.test(rest) && !startsToken(scan))) return false;
    const tokens = pushKnownWords(scan, number.words, dictionary);
    if (!tokens) return false;
    if (number.plural) {
        const last = tokens[tokens.length - 1];
        last.phones = withSuffixS(last.phones);
    }
    scan.offset += number.length;
    return true;
}

/** The A of "Q&A", "Q&As", "A&E" and "Vitamin A" is the letter, not the article. */
function letterA(word, { input, offset }, dictionary) {
    if (!/^As?$/.test(word)) return null;
    const name = letterName('A', dictionary);
    // "A. A. Milne", "A, B and C": no article stands before a mark. "A... man" has one.
    if (word === 'A' && /^(?:\.(?!\.)|[,;:)])/.test(input.slice(offset, offset + 2))) return name;
    const start = offset - word.length;
    const besideAnd = input[start - 1] === '&' || input[offset] === '&';
    if (word === 'As') return besideAnd ? withSuffixS(name) : null;
    // The article has a small letter inside a sentence. In a title ("A Man and
    // A Plan") the next word has a capital too.
    const inSentence = /[a-z\d],?\s+$/i.test(input.slice(Math.max(0, start - 4), start)) &&
        /^(?:\s+[a-z]|\s*(?:[.,!?;:)"”]|$))/.test(input.slice(offset, offset + 4));
    // "A-1" comes here as "A 1". After a small word ("the A 1 road") it is the
    // letter. After a capitalized one it is the letter if the sentence goes on in
    // small letters ("an Audi A 3 and"), not in a title ("Why A 4-Day Week Works").
    const beforeNumber = /(?:^|\s)[a-z]+\s+$/.test(input.slice(Math.max(0, start - 20), start)) ?
        /^\s+\d/.test(input.slice(offset, offset + 4)) :
        /[A-Za-z\d],?\s+$/.test(input.slice(Math.max(0, start - 4), start)) &&
            /^\s+\d+(?:\s+[a-z]|\s*[.,!?;:)])/.test(input.slice(offset, offset + 16));
    return besideAnd || inSentence || beforeNumber ? name : null;
}

const TITLES = Object.freeze({
    Capt: 'captain', Col: 'colonel', Dr: 'doctor', Gen: 'general', Gov: 'governor', Lt: 'lieutenant',
    Maj: 'major', Mr: 'mr', Mrs: 'mrs', Ms: 'ms', Prof: 'professor', Rev: 'reverend', Sen: 'senator',
    Sgt: 'sergeant', St: 'saint',
});
/** These are also words or names: "Gen Z", "Rev Up". */
const TITLES_WITH_DOT = new Set(['Col', 'Gen', 'Gov', 'Maj', 'Rev', 'Sen']);
/** Words that begin a sentence after "Main St.", and words before a name with "Saint" ("Mount St. Helens"). */
const SENTENCE_START = new RegExp('^(?:After|All|An?|And|Any|Are|As|At|Before|Both|But|By|Did|Do|Does|Each|Every|Everybody|' +
    'Everyone|Few|For|From|Had|Has|He|Her|Here|His|How|However|I|If|In|Is|It|Its|Later|Many|Most|My|No|Nobody|Not|Nothing|' +
    'Now|On|Once|One|Our|She|Since|So|Some|Somebody|Someone|Soon|That|The|Their|Then|There|These|They|This|Those|To|Today|' +
    "Two|Until|Was|We|Were|What|When|Where|While|Who|Why|With|You|Your)(?![\\w'’.])", 'i');
const BEFORE_SAINT = /^(?:Cape|East|Fort|Gulf|Lake|Mount|Mt|New|North|Old|Point|Port|South|West|Mrs?|Ms|Prof|Dr)$/;
/** "New York St. Patrick's Day": before these, "St." is a street only with "on" or a number. */
const SAINT = new RegExp('^(?:Alban|Andrew|Anne?|Anthony|Augustine|Bart|Barbara|Basil|Benedict|Bernard|Catherine|Charles|' +
    'Christopher|Clair|Clare|Clement|Cloud|Croix|David|Dominic|Elizabeth|Francis|George|Gregory|Helen|Ignatius|Ives|James|' +
    'Jerome|John|Joseph|Jude|Kitts|Lawrence|Louis|Lucia|Luke|Margaret|Mark|Martin|Mary|Matthew|Michael|Moritz|Nicholas|' +
    'Patrick|Paul|Peter|Petersburg|Philip|Sebastian|Stephen|Teresa|Thomas|Tropez|Valentine|Vincent)' +
    "(?:['’]?s)?\\b", 'i');
/** "On Friday St. Louis won", and with SENTENCE_START "When Dr. No came": no streets. */
const DAY_OR_MONTH = /^(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|January|February|March|April|May|June|July|August|(?:Septem|Octo|Novem|Decem)ber|Christmas|Easter)$/;
const ORDINAL = '(?:(?<!\\b[Aa]t )first|second|third|(?:four|fif|six|seven|eigh|nin|ten|eleven|twelf|' +
    '(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)tie|hundred)th)';
const AFTER_ORDINAL = new RegExp(`\\b${ORDINAL}\\s+$`);
const AFTER_NUMBER = /\d[a-z]*\s+(?:[A-Z][\w']*\s+){1,3}$/;
const AFTER_PREPOSITION = /\b(?:[Oo]n|[Aa]long|[Oo]ff|[Dd]own|[Aa]cross|[Nn]ear)\s+(?:[A-Z][\w']*\s+){1,3}$/;

/**
 * Whether "St." or "Dr." is the end of an address: "to Main St.", "12 Elm Dr.",
 * "42nd St." That needs a name or number before it. Without a number, a name
 * after "Dr." is that of a doctor. docs/english-g2p-validation.md has the rules.
 */
function isStreet({ title, dot, before, after }) {
    // But "the 50th St. Patrick's Day parade".
    if (title === 'St' && AFTER_ORDINAL.test(before)) return !SAINT.test(after);
    const name = /(?:^|\s)([A-Z][\w'’]*)\s+$/.exec(before)?.[1];
    if (!name || SENTENCE_START.test(name) || DAY_OR_MONTH.test(name) || (title === 'St' && BEFORE_SAINT.test(name))) return false;
    if (SENTENCE_START.test(after) || AFTER_NUMBER.test(before)) return true;
    if (title === 'Dr') return false;
    if (AFTER_PREPOSITION.test(before)) return true;
    // Without a dot, "St" is mostly a saint: "Stuart St Clair".
    return (Boolean(dot) || name === 'Wall') && /[a-z]/.test(name) && !SAINT.test(after);
}

/** "Dr. Smith" as "doctor Smith", without the pause that the dot would make (#385). */
function readTitle(scan, dictionary) {
    const [text, written, dot] = /^([A-Z][A-Za-z]{1,3})(\.?)(?=\s+[A-Z])/.exec(
        scan.input.slice(scan.offset, scan.offset + 12)) || [];
    if (!text || !startsToken(scan)) return false;
    const title = written === written.toUpperCase() ? written[0] + written.slice(1).toLowerCase() : written;
    const phones = Object.hasOwn(TITLES, title) && dictionary.get(TITLES[title]);
    if (!phones || (!dot && TITLES_WITH_DOT.has(title))) return false;
    if ((title === 'St' || title === 'Dr') && isStreet({
        title, dot,
        before: scan.input.slice(Math.max(0, scan.offset - 60), scan.offset),
        after: scan.input.slice(scan.offset + text.length, scan.offset + text.length + 20).trimStart(),
    })) return false;
    scan.tokens.push({ type: 'word', text: TITLES[title], phones });
    scan.offset += text.length;
    return true;
}

function readWord(scan, dictionary) {
    if (readTitle(scan, dictionary)) return true;
    WORD.lastIndex = scan.offset;
    const word = WORD.exec(scan.input)?.[0];
    if (!word) return false;
    const start = scan.offset;
    scan.offset += word.length;
    const inCapitals = isInCapitals(scan, start, scan.offset, dictionary);
    // "AT&T": beside "&" it is not the word "at".
    const isAtAndT = word === 'AT' && /^\s?&\s?T\b/.test(scan.input.slice(scan.offset, scan.offset + 5));
    const letters = isAtAndT ? letterTokens(word, dictionary) : abbreviationTokens(word, inCapitals, dictionary);
    if (letters) {
        scan.tokens.push(...letters);
        return true;
    }
    const key = word.toLowerCase();
    let phones = letterA(word, scan, dictionary) || dictionary.get(key);
    // A plural possessive ("students'"), unless the mark closes a quotation.
    if (scan.input[scan.offset] === "'" && dictionary.has(key + "'") &&
        !(scan.singleOpen && phones)) {
        phones = dictionary.get(key + "'");
        scan.offset++;
    }
    const parts = phones ? null : hyphenParts(word, inCapitals, dictionary);
    if (parts) scan.tokens.push(...parts);
    else {
        // "com-piler" is a word that was split at the end of a line.
        const whole = key.replaceAll('-', '');
        phones ||= dictionary.get(whole) || pronounceWordForm(whole, dictionary);
        scan.tokens.push({ type: 'word', text: word, phones, inCapitals });
    }
    return true;
}

/**
 * Kokoro has no single quotation mark, so a pair becomes “ ”. An unpaired one
 * is an apostrophe and has no sound.
 */
function readSingleQuote(scan, opens) {
    if (scan.singleOpen) {
        if (opens) return;
        scan.tokens.push({ type: 'close', text: '”' });
        scan.singleOpen = false;
    } else if (opens && /'(?![a-z])/i.test(scan.input.slice(scan.offset + 1))) {
        scan.tokens.push({ type: 'open', text: '“' });
        scan.singleOpen = true;
    }
}

/** "≥" as "at least", and "²" as "squared" after "5 m", but not after a word. */
function readSymbolWords(scan, dictionary) {
    const symbol = scan.input[scan.offset];
    const [before, after, inPlace] = SYMBOL_WORDS_IN_PLACE[symbol] || [];
    const words = inPlace && before.test(scan.input.slice(Math.max(0, scan.offset - 12), scan.offset)) &&
        after.test(scan.input.slice(scan.offset + 1, scan.offset + 4)) ? inPlace : SYMBOL_WORDS[symbol];
    if (!words || !pushKnownWords(scan, words.split(' '), dictionary)) return false;
    scan.offset++;
    return true;
}

/** Letters and digits of other scripts and amounts of money carry the text; emoji and signs can be left out. */
function readUnsupported(scan) {
    const text = String.fromCodePoint(scan.input.codePointAt(scan.offset));
    scan.tokens.push({ type: 'unsupported', offset: scan.offset, silent: /[^\p{L}\p{N}\p{Sc}]|[⁰¹²³⁴-⁹]/u.test(text) });
    scan.offset += text.length;
}

function readMark(scan, dictionary) {
    if (readSymbolWords(scan, dictionary)) return;
    const source = scan.input[scan.offset];
    const hyphens = /^-*/.exec(scan.input.slice(scan.offset))[0].length;
    const isDash = hyphens > 1 || (hyphens === 1 && startsToken(scan) &&
        /\s/.test(scan.input[scan.offset + 1]));
    const character = isDash ? '—' : SAME_MARKS[source] || source;
    const starts = startsToken(scan);
    const opens = starts && /\S/.test(scan.input[scan.offset + 1] || ' ');
    if (character === "'") {
        readSingleQuote(scan, opens);
    } else if (character === '"') {
        // Spacing shows the direction; with a space on both sides, alternate.
        scan.doubleOpen = starts && !opens ? !scan.doubleOpen : opens;
        scan.tokens.push({ type: scan.doubleOpen ? 'open' : 'close', text: '"' });
    } else if (CLOSING.includes(character)) {
        scan.tokens.push({ type: 'close', text: character });
    } else if (OPENING.includes(character)) {
        scan.tokens.push({ type: 'open', text: character });
    } else {
        readUnsupported(scan);
        return;
    }
    scan.offset += hyphens || 1;
}

// Letters that Unicode does not take apart into a base letter and a mark.
const PLAIN_LETTERS = Object.freeze({
    ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i',
});

/** "Beyoncé" as "Beyonce": the dictionary has no accents. */
function withoutAccents(text) {
    return text.normalize('NFD')
        .replace(/([a-z])\p{M}+/giu, '$1')
        .replace(/[ßæœøłđðþı]/giu, (letter) => {
            const plain = PLAIN_LETTERS[letter.toLowerCase()];
            return letter === letter.toLowerCase() ? plain : plain[0].toUpperCase() + plain.slice(1);
        })
        .normalize('NFC');
}

/** Another way to write the same: "ﬁrst", "H₂O", "well‑known", "hy\u00ADphen", "10⁻³" and "< .05". */
function plainCharacters(text) {
    return text.replace(/[\p{Cf}\uFE0E\uFE0F]/gu, '')
        .replace(/[\u2010\u2011]/g, '-')
        // "²" and "³" have words of their own. A year has a footnote, and "¹" is always one.
        .replace(/(?<=\d|(?<![\p{L}'’])[a-z])(?<!(?:^|\D)(?:1\d|20)\d\d)\s?(?![²³¹](?![⁰¹²³⁴-⁹]))(⁻?[⁰¹²³⁴-⁹]+)(?![⁺⁻])/giu,
            (_match, power) => '^' + power.normalize('NFKD'))
        // ".3 percent" and "$.50", but not "2.0.1", "No.5" or a footnote ("5%.3"). A straight
        // quotation mark that follows a space opens the quotation: 'a ".300 hitter"' (#424).
        .replace(/(?<![\p{L}\p{N}.)\]”’»%‰°™®©*†‡]|[^\s([]["'])\.(?=\d)/gu, '0.')
        .replace(/(?![a-z])\p{L}|[₀-₉]/giu, (character) => character.normalize('NFKD'));
}

/**
 * Split English text into pronounced words and punctuation. Words that are neither in
 * the dictionary nor a regular form of its words have no `phones`; unsupported characters are reported as such,
 * so callers decide whether to fail or to continue.
 */
function tokenizeEnglish(text, dictionary) {
    const scan = {
        input: withoutAccents(plainCharacters(text)).replace(/[‘’]/g, "'"),
        offset: 0, tokens: [], singleOpen: false, doubleOpen: false,
    };
    while (scan.offset < scan.input.length) {
        if (/\s/u.test(scan.input[scan.offset])) { scan.offset++; continue; }
        if (readInitialism(scan, dictionary) || readDetachedPossessive(scan) ||
            readElidedWord(scan, dictionary) ||
            readNumberOrCode(scan, dictionary) || readWord(scan, dictionary)) continue;
        readMark(scan, dictionary);
    }
    return scan.tokens;
}

/**
 * List alphabetic tokens missing from the local CMUdict map (OOV).
 * Diagnostic only — continues past digits/emoji/punctuation so later OOV
 * words are still reported. Synthesis rejection stays in phonemizeEnglish.
 */
export function listUnsupportedEnglishWords(text, dictionary) {
    if (typeof text !== 'string' || !(dictionary instanceof Map)) {
        throw new TypeError('English text and a dictionary are required');
    }
    return tokenizeEnglish(text, dictionary)
        .filter(token => token.type === 'word' && !token.phones)
        .map(token => token.text);
}

/**
 * An unknown word as the names of its letters, which nobody can take for a guessed
 * pronunciation. The known parts of "Zzgadget-like" are read as words.
 */
function spellWord({ text, inCapitals }, dictionary) {
    const [, name, possessive] = /^(.*?)('s)?$/i.exec(text);
    const tokens = name.split(/['-]/).flatMap((part, index) => {
        const key = part.toLowerCase();
        const phones = (index === 0 && /^re-/i.test(name) && PREFIX_RE) || (part.length > 1 &&
            (dictionary.get(key) || pronounceWordForm(key, dictionary)));
        return abbreviationTokens(part, inCapitals, dictionary) ||
            (phones ? { type: 'word', text: part, phones } : letterTokens(part, dictionary));
    });
    if (possessive) tokens.push({ type: 'word', text, phones: withSuffixS(tokens.pop().phones) });
    return tokens;
}

/**
 * Spelled out, a sentence in another language is of no use to anyone. Unlike the
 * names in English text, its unknown words mostly start with a small letter.
 */
function isOtherLanguage(tokens) {
    const words = tokens.filter(({ type }) => type === 'word');
    const unknown = words.filter(({ text, phones }) => !phones && /^[a-z]/.test(text)).length;
    return unknown >= 3 && unknown >= words.length / 4;
}

function renderEnglishPhonemes(text, dictionary, spellUnknownWords) {
    if (typeof text !== 'string' || !text.trim() || text.length > 20000 ||
        !(dictionary instanceof Map)) {
        throw new TypeError('Bounded English text and a dictionary are required');
    }
    let output = '';
    let attachNext = true;
    let tokens = tokenizeEnglish(text, dictionary);
    // Only symbols: nothing would be left to read.
    const hasWords = tokens.some(({ type }) => type === 'word');
    if (spellUnknownWords && hasWords && !isOtherLanguage(tokens)) {
        tokens = tokens.filter(({ silent }) => !silent).flatMap((token) => (
            token.type === 'word' && !token.phones ? spellWord(token, dictionary) : token));
    }
    for (const token of tokens) {
        if (token.type === 'unsupported') {
            throw new RangeError('Unsupported English text at offset ' + token.offset);
        }
        if (token.type === 'word' && !token.phones) {
            throw new RangeError('Missing English pronunciation for ' +
                JSON.stringify(token.text) + '; no remote TTS fallback');
        }
        if (!attachNext && token.type !== 'close') output += ' ';
        output += token.type === 'word' ? toIpa(token.phones, token.text) : token.text;
        attachNext = token.type === 'open';
    }
    return output;
}

/** spellUnknownWords: read on; spell unknown words and leave out symbols without words. */
export function phonemizeEnglish(text, dictionary, { spellUnknownWords = false } = {}) {
    const phonemes = renderEnglishPhonemes(text, dictionary, spellUnknownWords);
    tokenizePhonemes(phonemes); // fail rather than discard unsupported symbols
    return phonemes;
}

// Validate the whole request before model startup, then split only at the
// existing normalized word separators. Attached punctuation stays with its
// word; no partial words, missing pronunciations or unknown symbols are dropped.
// maxPhonemes caps graph size for voice binaries with fewer style rows than
// the tokenizer max (e.g. af_bella.bin has 510 styles → max index 509).
export function phonemizeEnglishChunks(text, dictionary, maxPhonemes = MAX_PHONEMES,
    { spellUnknownWords = false } = {}) {
    if (!Number.isSafeInteger(maxPhonemes) || maxPhonemes < 1 || maxPhonemes > MAX_PHONEMES) {
        throw new RangeError('maxPhonemes must be an integer from 1 to ' + MAX_PHONEMES);
    }
    const phonemes = renderEnglishPhonemes(text, dictionary, spellUnknownWords);
    const chunks = [];
    let current = '';
    let count = 0;
    for (const word of phonemes.split(' ')) {
        const wordTokens = tokenizePhonemes(word);
        const nextCount = count + (current ? 1 : 0) + wordTokens.length;
        if (nextCount > maxPhonemes) {
            if (!current) {
                throw new RangeError(
                    'English word exceeds voice style capacity (' + maxPhonemes + ' phonemes)');
            }
            chunks.push(current);
            current = word;
            count = wordTokens.length;
            if (count > maxPhonemes) {
                throw new RangeError(
                    'English word exceeds voice style capacity (' + maxPhonemes + ' phonemes)');
            }
        } else {
            current += (current ? ' ' : '') + word;
            count = nextCount;
        }
    }
    if (current) chunks.push(current);
    return chunks;
}

/**
 * The text of a dictionary asset, or null if it is not installed.
 *
 * Inference only reads local Cache Storage. Downloads require an explicit
 * click in the model manager; speech text never goes to GitHub.
 */
export async function readCachedDictionary(manifest, asset, browserApi, cacheStorage, fetchImpl = () => {}) {
    const store = new ModelDataStore({
        origin: browserApi.runtime.getURL('/'),
        cacheStorage, fetchImpl, responseClass: globalThis.Response, streamClass: globalThis.TransformStream,
    });
    if (!(await store.status(manifest)).ready) return null;
    const cache = await cacheStorage.open('kokoro-model-data-v1');
    const response = await cache.match(store.key(manifest, asset));
    if (!store.isCurrent(response, asset)) {
        throw new Error('English pronunciation dictionary missing from local cache');
    }
    // Cache headers only prove which digest was expected when downloaded.
    // Verify the actual small dictionary bytes before using them as phonemes.
    // Clone so reading the digest does not consume the response used for parsing.
    if (!await store.cachedBytesMatch(response.clone(), asset)) {
        throw new Error('English dictionary failed SHA-256 integrity verification. ' +
            'Use Verify cached data, then Download to repair it.');
    }
    const contents = await response.text();
    if (contents.length > 8_000_000) throw new RangeError('Pronunciation dictionary exceeds safety bound');
    return contents;
}

export async function loadCachedEnglishLexicon(browserApi, cacheStorage, fetchImpl) {
    const manifest = dictionaryManifest();
    const contents = await readCachedDictionary(
        manifest, manifest.assets[0], browserApi, cacheStorage, fetchImpl);
    if (contents === null) {
        throw new Error('English dictionary not installed. Download it in the TTS model manager.');
    }
    return parseEnglishLexicon(contents);
}
