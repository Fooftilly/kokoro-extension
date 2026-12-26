import { findRange } from './dom-utils.js';
import { blankCitations, closeCitationGaps, findSkippedBlocks } from './skip-rules.js';

/** Apostrophe variants: straight, curly right, modifier letter apostrophe */
const APOSTROPHE_CLASS = "['\u2019\u02BC]";

/**
 * Bases whose bare `'s` is an unambiguous contraction of "is"/"has"/"us" (let's).
 * All other `WORD's` forms are treated as possessives and are not expanded.
 */
const SAFE_CONTRACTION_S_BASES = new Set([
    // Truly unambiguous contraction bases only. Indefinite pronouns
    // (someone/everybody/…) are valid possessives and must stay protected.
    'it', 'that', 'he', 'she', 'what', 'who', 'there', 'here', 'let',
    'how', 'where', 'when', 'why', 'this'
]);

/**
 * Expand recognized contractions via compromise, but do not expand ambiguous bare `'s`
 * possessives (e.g. Perseverance's → must not become "Perseverance is").
 * Unambiguous forms (it's, that's, n't, 're, 'll, 've, 'm, …) still expand.
 */
export function expandContractionsSafely(text, nlp = (typeof window !== 'undefined' ? window.nlp : undefined)) {
    if (!nlp || typeof text !== 'string' || !text) return text;

    const placeholders = [];
    const protect = (match) => {
        placeholders.push(match);
        return `\uE000POS${placeholders.length - 1}\uE001`;
    };
    // Unicode-aware word boundaries so accented bases (Renée's) are protected too.
    // ALLCAPS initialisms (IT's, LLM's) are always protected — even if the lowercase
    // form is a safe contraction base — so later initialism formatting still runs.
    const protectedText = text.replace(
        new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(\\p{L}[\\p{L}\\p{M}\\p{N}]*)(${APOSTROPHE_CLASS}s)(?![\\p{L}\\p{M}\\p{N}])`, 'gu'),
        (match, word) => {
            const isSafeContraction =
                SAFE_CONTRACTION_S_BASES.has(word.toLowerCase()) && !/^[A-Z]{2,}$/.test(word);
            return isSafeContraction ? match : protect(match);
        }
        // Compromise reads the numbers of "CVE-2024-3094" as a range (#352).
    ).replace(/(?<![\p{L}\p{N}-])\p{Lu}[\p{Lu}\p{N}]*(?:-\d+){2,}(?![\p{L}\p{N}-])/gu, protect);

    try {
        const doc = nlp(protectedText);
        doc.contractions().expand();
        let out = doc.text();
        placeholders.forEach((orig, i) => {
            out = out.replace(`\uE000POS${i}\uE001`, orig);
        });
        return out;
    } catch (e) {
        console.warn('Compromise normalization failed', e);
        return text;
    }
}

/**
 * Spell out an initialism and attach plural/possessive suffix for TTS.
 * Plural: MMCs → "M M Cs" (suffix glued to last letter).
 * Possessive: MMC's / MMC’s → "M M C 's" (space + normalized apostrophe-s).
 */
export function formatInitialismWithSuffix(acronym, suffix) {
    const spaced = acronym.split('').join(' ');
    const cleanSuffix = suffix.replace(new RegExp(APOSTROPHE_CLASS, 'g'), "'");
    if (cleanSuffix === 's') {
        return `${spaced}${cleanSuffix}`;
    }
    return `${spaced} ${cleanSuffix}`;
}

/** Scripts written without spaces between words. */
const UNSPACED_SCRIPT_CHARS =
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;

/**
 * Word count for the short-sentence merge heuristics. Unspaced scripts are
 * estimated at two characters per word; otherwise a whole paragraph of them
 * would count as a few words and collapse into one sentence.
 */
function countWords(text) {
    return text.trim().split(/\s+/).reduce((total, word) => {
        if (!/[\p{L}\p{N}]/u.test(word)) return total;
        const unspaced = (word.match(UNSPACED_SCRIPT_CHARS) || []).length;
        return total + Math.max(1, Math.ceil(unspaced / 2));
    }, 0);
}

function protectPronunciations(text) {
    const Dict = globalThis.KokoroPronunciationDictionary;
    if (!Dict) return { text, restore: (value) => value };
    const { rules } = Dict.normalizeStored(window.kokoroCustomPronunciations);
    return Dict.protectMatches(text, rules);
}

/** A pronunciation rule can make text without letters or digits readable. */
function isSpeakable(text, readable) {
    if (readable.test(text)) return true;
    const pronunciations = protectPronunciations(text);
    return readable.test(pronunciations.restore(pronunciations.text));
}

/** What the player draws for a speech block. */
function renderBlockFor(block, content) {
    const renderBlock = { type: block.type === 'text' ? 'paragraph' : block.type, ...content };
    if (block.isQuote) renderBlock.isQuote = true;
    if (block.type === 'list-item') {
        renderBlock.depth = block.depth || 0;
        renderBlock.listType = block.listType || 'ul';
        if (Number.isInteger(block.number)) renderBlock.number = block.number;
        if (block.isContinued) renderBlock.isContinued = true;
    }
    return renderBlock;
}

const ANY_SCRIPT = /[\p{L}\p{N}]/u;
const LATIN_ONLY = /[a-zA-Z0-9]/;

const SHORT_SCALES = Object.freeze({
    k: 'thousand', m: 'million', mn: 'million', b: 'billion', bn: 'billion', t: 'trillion', tn: 'trillion',
});
const AMOUNT = String.raw`\d[\d,]*(?:\.\d+)?`;
/** "$2.5m", "£3 bn" and both ends of "€3m-5m". Units such as "m²" are left out. */
const SHORT_AMOUNT = new RegExp(String.raw`([$€£¥]\s?${AMOUNT}(?:(?:[kmbt]|[mbt]n)?\s?[-–]\s?${AMOUNT})?)` +
    String.raw`(?:([kmbt]|[mbt]n)|\s(m|[mbt]n))(?![\p{L}\p{N}²³&])`, 'giu');
const SHORT_BILLIONS = new RegExp(String.raw`(?<![\d.,]|\p{L})(${AMOUNT})\s?(bn)(?![\p{L}\p{N}])`, 'giu');

const EUROPEAN_AMOUNT = String.raw`\d{1,3}(?:[\u0020\u00a0\u202f]\d{3})+(?:[.,]\d{1,2})?|\d[\d.,]*(?<![.,])`;
/** "5 €", "5m €", "5-10 €" and "2,5 Mio. €": the sign after the number (#341). */
const AMOUNT_BEFORE_SIGN = new RegExp(String.raw`(?<![\p{L}\d.,$€£¥]|[$€£¥][\s\u00a0])((?:${EUROPEAN_AMOUNT})\s?[-–]\s?)?(${EUROPEAN_AMOUNT})` +
    String.raw`(?:\s?(k|m|mn|mio\.?|b|bn|mrd\.?|t|tn|thousand|million|billion|trillion))?\s?([$€£¥])(?![\p{L}\p{N}])`, 'giu');

/** "1.234,50" and "10 000" as "1234.50" and "10000"; "1,234.50" does not change. */
function plainAmount(amount) {
    const digits = amount.replace(/(?<=\d)[\u0020\u00a0\u202f](?=\d)/g, '');
    if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(digits)) return digits.replaceAll('.', '').replace(',', '.');
    return digits.replace(/^(\d+),(\d{1,2})$/, '$1.$2');
}

/** Writes "5m €" as "€5m", which every voice reads as an amount. */
function moveSignToFront(text) {
    return text.replace(AMOUNT_BEFORE_SIGN, (_match, from, amount, scale, sign) => {
        const start = from ? plainAmount(from.replace(/\s?[-–]\s?$/, '')) + '-' : '';
        const letters = (scale || '').toLowerCase().replace(/^mio\.?$/, 'million').replace(/^mrd\.?$/, 'billion');
        return sign + start + plainAmount(amount) + (letters.length > 2 ? ' ' : '') + letters;
    });
}

/** Writes "$2.5m" as "$2.5 million", which every voice reads as an amount. */
function expandShortScales(text) {
    const scale = (letters) => ' ' + SHORT_SCALES[letters.toLowerCase()];
    return text
        .replace(SHORT_AMOUNT, (_match, amount, attached, spaced) =>
            amount.replace(/(?<=\d)([kmbt]|[mbt]n)(?=\s?[-–])/iu, scale) + scale(attached || spaced))
        .replace(SHORT_BILLIONS, (_match, amount, letters) => amount + scale(letters));
}

/**
 * Phonetic expansion for multilingual Latin text: writes special characters
 * closer to their native sounds, for a voice that guesses from the letters.
 */
function expandAccents(text) {
    return text
        // Slavic & Turkish (Common 'sh' and 'ch' sounds)
        .replace(/ş|š/g, 'sh').replace(/Ş|Š/g, 'Sh')
        .replace(/ć/g, 'tsh').replace(/Ć/g, 'Tsh')
        .replace(/č/g, 'ch').replace(/Č/g, 'Ch')
        .replace(/đ/g, 'dj').replace(/Đ/g, 'Dj')
        .replace(/ž/g, 'zh').replace(/Ž/g, 'Zh')
        // Case-specific ç: Turkish/Albanian (ch) vs French/Portuguese (s)
        // We default to 'ch' as it is often a distinct phonetic marker, but 's' is also common.
        // Given the goal of "better than flat", 'ch' is a stronger shift.
        .replace(/ç/g, 'ch').replace(/Ç/g, 'Ch')
        // Spanish & Portuguese
        .replace(/ñ/g, 'ny').replace(/Ñ/g, 'Ny')
        // German
        .replace(/ä/g, 'ae').replace(/Ä/g, 'Ae')
        .replace(/ö/g, 'oe').replace(/Ö/g, 'Oe')
        .replace(/ü/g, 'ue').replace(/Ü/g, 'Ue')
        .replace(/ß/g, 'ss')
        // Turkish Soft G
        .replace(/ğ/g, 'h').replace(/Ğ/g, 'H')
        // Nordic
        .replace(/ø/g, 'oe').replace(/Ø/g, 'Oe')
        .replace(/å/g, 'aa').replace(/Å/g, 'Aa')
        .replace(/æ/g, 'ae').replace(/Æ/g, 'Ae');
}

const DENOMINATORS = Object.freeze({
    1: 'whole', 2: 'half', 3: 'third', 4: 'quarter', 5: 'fifth', 8: 'eighth', 9: 'ninth',
    10: 'tenth', 12: 'twelfth', 100: 'hundredth',
});

/**
 * @param {object[]} blocks
 * @param {{ segment: Function }} segmenter
 * @param {{ latinOnly?: boolean, keepWordHyphens?: boolean, keepAccents?: boolean,
 *   skipRules?: object, skipPlan?: object, skipOffset?: number }} [options]
 *   latinOnly: leave out sentences without Latin letters or digits, for a
 *   backend that cannot speak them. keepWordHyphens: for a voice that reads
 *   "well-known" and "com-piler" itself; otherwise a space takes the place of
 *   the hyphen. keepAccents: for a voice that looks words up; otherwise "ñ"
 *   becomes "ny". skipRules: what to show but not read (#203).
 *   skipPlan, skipOffset: findSkippedBlocks() of the chapter that these blocks
 *   are a part of, and their place in it
 * @returns {{ sentences: object[], renderData: object[], skippedCount: number,
 *   skippedByRule: Object<string, number> }}
 */
export function processContent(blocks, segmenter, {
    latinOnly = false, keepWordHyphens = false, keepAccents = false, skipRules = {}, skipPlan = null, skipOffset = 0,
} = {}) {
    const readable = latinOnly ? LATIN_ONLY : ANY_SCRIPT;
    let skippedCount = 0; // sentences left out only because of latinOnly
    const sentences = [];
    const renderData = [];
    let globalIndex = 0;
    const { skipped, hasReferences } = skipPlan || findSkippedBlocks(blocks, skipRules);
    const skippedByRule = {};
    const countSkipped = (rule, count = 1) => {
        if (count > 0) skippedByRule[rule] = (skippedByRule[rule] || 0) + count;
    };

    blocks.forEach((block, blockIndex) => {
        if (block.type === 'image') {
            renderData.push(block);
        } else if (block.type === 'caption' || block.type === 'silent' || block.type === 'code') {
            renderData.push(block);
        } else if (block.type === 'html') {
            const safeHtml = window.DOMPurify.sanitize(block.html, {
                // Allow some table/figure tags and attributes if they were stripped by default settings
                ADD_TAGS: ['table', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'figure', 'figcaption'],
                ADD_ATTR: ['src', 'alt', 'colspan', 'rowspan']
            });
            renderData.push({ type: 'html', html: safeHtml, content: block.content });
        } else if (block.type === 'text' || block.type === 'list-item' || /^h[1-6]$/.test(block.type)) {
            const html = block.html || block.content;

            const docParser = new DOMParser();
            const tempDoc = docParser.parseFromString(window.DOMPurify.sanitize(html), 'text/html');
            const tempDiv = tempDoc.body;

            // A line break separates words, but textContent has nothing for it.
            tempDiv.querySelectorAll('br').forEach(br => br.after(' '));

            const plainText = tempDiv.textContent.replace(/[\n\r]/g, ' ');
            if (!plainText.trim()) return;

            const skippedBy = skipped.get(blockIndex + skipOffset);
            if (skippedBy) {
                countSkipped(skippedBy, /^h[1-6]$/.test(block.type) ? 0 : 1);
                renderData.push(renderBlockFor(block, { skipped: true, blockIndex, html }));
                return;
            }

            const speech = skipRules.citations
                ? blankCitations(plainText, tempDiv, { hasReferences })
                : { text: plainText, count: 0 };
            countSkipped('citations', speech.count);
            const rawSegments = Array.from(segmenter.segment(speech.text));
            const mergedSegments = [];

            const abbrevRegex = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|approx|Vol|Ch|Fig|Ref|Eq|No|pp|p|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.$/i;
            const titleRegex = /\b(?:Capt|Col|Gen|Gov|Lt|Maj|Rev|Sen|Sgt)\.$/; // "gen." and "rev." are other words

            for (const seg of rawSegments) {
                const segText = seg.segment;
                if (!segText.trim()) continue;
                if (!isSpeakable(segText, readable)) {
                    if (ANY_SCRIPT.test(segText)) skippedCount++;
                    continue;
                }

                if (mergedSegments.length > 0) {
                    const last = mergedSegments[mergedSegments.length - 1];
                    const lastText = last.text;
                    const trimmedLast = lastText.trim();

                    const isAbbrev = abbrevRegex.test(trimmedLast) || titleRegex.test(trimmedLast);
                    const endsWithStrictDot = lastText.endsWith('.');
                    const isInitial = /(?:^|[\s\.])[A-Z]\.$/.test(trimmedLast);

                    const lastWordCount = countWords(trimmedLast);
                    const currWordCount = countWords(segText);

                    // Merging if either side is tiny (1-2 words) AND both are relatively short
                    const isTiny = lastWordCount <= 2 || currWordCount <= 2;
                    const isBothShort = lastWordCount < 10 && currWordCount < 10;

                    // Merging if either side is short (3 words) and not ending in hard punctuation
                    const isShort = lastWordCount < 4 || currWordCount < 4;

                    const endsWithPunctuation = /[.!?。！？।]['"\u201D\u2019」』]?\s*$/.test(lastText);

                    const startsWithQuote = /^['"\u201D\u2019\u2018\u201C\u02BC]/.test(segText.trim());
                    const startsWithLower = /^[a-z]/.test(segText.trim());

                    const endsWithQuote = /['"\u201D\u2019]$/.test(trimmedLast);
                    const introStartRegex = /^(?:In|With|As|From|Under|On|At|By)\s+['"\u201C\u2018]/;
                    const isIntroQuote = introStartRegex.test(trimmedLast) && endsWithQuote;

                    // Improved Quote Balancing
                    // We ignore single quotes because they are too ambiguous with apostrophes (e.g. John's)
                    const countDoubleQuotes = (str) => {
                        const straight = (str.match(/"/g) || []).length;
                        const open = (str.match(/\u201C/g) || []).length;
                        const close = (str.match(/\u201D/g) || []).length;
                        return { straight, open, close };
                    };
                    const dblQuotesSoFar = countDoubleQuotes(lastText);
                    const isUnbalancedDouble = (dblQuotesSoFar.straight % 2 !== 0) || (dblQuotesSoFar.open > dblQuotesSoFar.close);

                    const openParens = (lastText.match(/\(/g) || []).length;
                    const closeParens = (lastText.match(/\)/g) || []).length;
                    const isUnbalancedParens = openParens > closeParens;

                    const shouldMergeShort = (isTiny && (isBothShort || isUnbalancedDouble || isUnbalancedParens)) || (isShort && !endsWithPunctuation);

                    const startsWithParen = /^[\(\[]/.test(segText.trim());

                    if (isAbbrev || endsWithStrictDot || isInitial || shouldMergeShort || startsWithQuote || startsWithLower || isIntroQuote || isUnbalancedDouble || isUnbalancedParens || startsWithParen) {
                        last.text += segText;
                        last.end = seg.index + segText.length;
                        continue;
                    }
                }

                mergedSegments.push({
                    text: segText,
                    index: seg.index,
                    // Source end, not index + text length: a skipped segment
                    // can sit between two merged ones.
                    end: seg.index + segText.length
                });
            }

            const paraSentences = [];

            for (const seg of mergedSegments) {
                const segText = speech.count > 0 ? closeCitationGaps(seg.text) : seg.text;
                const range = findRange(tempDiv, seg.index, seg.end);
                let htmlFragment = segText;

                if (range) {
                    // Keep an image after the text of a list item: unlike one in
                    // a paragraph, it has no block of its own.
                    if (block.type === 'list-item' && !plainText.slice(seg.end).trim()) {
                        range.setEndAfter(tempDiv.lastChild);
                    }
                    const frag = range.cloneContents();
                    const span = document.createElement('span');
                    span.appendChild(frag);
                    htmlFragment = span.innerHTML;
                }

                // Match user pronunciation rules (#200) against the original wording,
                // as the popup preview does, before normalization rewrites it.
                const pronunciations = protectPronunciations(segText);
                let spokenText = pronunciations.text;

                // Compromise reads "10in-12in" as a range, but not after the rule below.
                spokenText = spokenText.replace(/(\din)\b\.?\s*[-–]\s*(?=\d+(?:\.\d+)?in\b)/gi, '$1 to ');

                // Attached inches ("27in", "12in.", "12-in", "24inx36in") are always a
                // measurement, unlike "12 in"; compromise would split them. Not "2-in-1".
                spokenText = spokenText.replace(
                    /(?:(?<![\p{L}\d_])|(?<=\d(?:in)?x))(\d+)(?:in(?=x\d|\b)|-in\b(?!-))\.?/giu, '$1 inches');

                // Before "3m" is taken for meters and "3bn" is split into letters.
                spokenText = expandShortScales(moveSignToFront(spokenText));

                // --- Compromise Normalization (contractions before acronyms/plurals) ---
                // Expand unambiguous contractions only; protect ambiguous bare 's possessives (#7).
                if (window.nlp) {
                    spokenText = expandContractionsSafely(spokenText);
                }

                // --- Specialized Normalization ---

                // -1. Remove Footnote Artifacts
                // Anchors start with a letter; "#123" is a number and "C#-based" is a word.
                spokenText = spokenText.replace(/#[A-Za-z_][\w-]+/g, '');
                spokenText = spokenText.replace(/(^|[\s(])#(\d+)\b/g, '$1number $2');
                // Remove hidden/invisible characters that often break regexes (BOM, ZWS, etc.)
                spokenText = spokenText.replace(/[\ufeff\u200b\u200c\u200d\u200e\u200f]/g, '');

                // -0. Heading Roman Numerals (e.g. "I — THE", "II. Part")
                // We target Roman numerals at the start of strings or after full stops, followed by a separator and a capitalized word.
                // This ensures "I" in "I — THE" is expanded to "one" despite being a single letter.
                const headingRomanMap = {
                    "I": "one", "II": "two", "III": "three", "IV": "four", "V": "five", "VI": "six", "VII": "seven", "VIII": "eight", "IX": "nine", "X": "ten"
                };
                spokenText = spokenText.replace(/(^|\n|\. |\! |\? )\s*\b(I|II|III|IV|V|VI|VII|VIII|IX|X)\b\s*(—|–|-|:|\.)\s+([A-Z])/g, (match, prefix, rom, sep, nextChar, offset, fullText) => {
                    const val = headingRomanMap[rom];
                    if (!val) return match;
                    // The initials of "I. M. Pei" and "W. V. Quine" (#379), but not "I. U.S. policy".
                    if (sep === '.' && rom.length === 1 && (/^\.\s/.test(fullText.slice(offset + match.length)) ||
                        (prefix === '. ' && /\b[A-Z]$/.test(fullText.slice(0, offset))))) return match;
                    const spaceBefore = (sep === '.' || sep === ':') ? '' : ' ';
                    return `${prefix}${val}${spaceBefore}${sep} ${nextChar}`;
                });

                // 0. Fix Symbols
                // Add a small pause (comma) after internal question/exclamation marks in merged sentences
                spokenText = spokenText.replace(/([?!])\s+(?=[a-zA-Z0-9“"‘'])/g, '$1, ');

                // Em-dash to comma for pause
                spokenText = spokenText.replace(/—/g, ', ');

                spokenText = spokenText.replace(/>\s*(\d)/g, 'greater than $1');
                spokenText = spokenText.replace(/(?<=\S)(?=<\s*\d)/g, ' ').replace(/<\s*(\d)/g, 'less than $1');

                // --- Ordinal Normalization ---
                const ordinalMap = {
                    1: 'first', 2: 'second', 3: 'third', 4: 'fourth', 5: 'fifth',
                    6: 'sixth', 7: 'seventh', 8: 'eighth', 9: 'ninth', 10: 'tenth',
                    11: 'eleventh', 12: 'twelfth', 13: 'thirteenth', 14: 'fourteenth', 15: 'fifteenth',
                    16: 'sixteenth', 17: 'seventeenth', 18: 'eighteenth', 19: 'nineteenth'
                };
                const ordinalTensMap = {
                    20: 'twentieth', 30: 'thirtieth', 40: 'fortieth', 50: 'fiftieth',
                    60: 'sixtieth', 70: 'seventieth', 80: 'eightieth', 90: 'ninetieth'
                };
                const cardinalTensMap = {
                    20: 'twenty', 30: 'thirty', 40: 'forty', 50: 'fifty',
                    60: 'sixty', 70: 'seventy', 80: 'eighty', 90: 'ninety'
                };
                const cardinalMap = {
                    1: 'one', 2: 'two', 3: 'three', 4: 'four', 5: 'five',
                    6: 'six', 7: 'seven', 8: 'eight', 9: 'nine', 10: 'ten',
                    11: 'eleven', 12: 'twelve', 13: 'thirteen', 14: 'fourteen', 15: 'fifteen',
                    16: 'sixteen', 17: 'seventeen', 18: 'eighteen', 19: 'nineteen'
                };

                const toCardinal = (n) => {
                    if (n < 20) return cardinalMap[n];
                    if (n < 100) {
                        const tens = Math.floor(n / 10) * 10;
                        const ones = n % 10;
                        if (ones === 0) return cardinalTensMap[tens];
                        return `${cardinalTensMap[tens]} ${cardinalMap[ones]}`;
                    }
                    if (n < 1000) {
                        const hundreds = Math.floor(n / 100);
                        const rem = n % 100;
                        const hundStr = `${toCardinal(hundreds)} hundred`;
                        if (rem === 0) return hundStr;
                        return `${hundStr} and ${toCardinal(rem)}`;
                    }
                    if (n < 1000000) {
                        const thousands = Math.floor(n / 1000);
                        const rem = n % 1000;
                        const thousandStr = `${toCardinal(thousands)} thousand`;
                        if (rem === 0) return thousandStr;
                        if (rem < 100) return `${thousandStr} and ${toCardinal(rem)}`;
                        return `${thousandStr} ${toCardinal(rem)}`;
                    }
                    return n.toString();
                };

                const numberToOrdinal = (numStr) => {
                    let n = typeof numStr === 'number' ? numStr : parseInt(numStr, 10);
                    if (isNaN(n)) return numStr;
                    if (n === 0) return numStr;

                    if (ordinalMap[n]) return ordinalMap[n];

                    if (n < 100) {
                        const tens = Math.floor(n / 10) * 10;
                        const ones = n % 10;
                        if (ones === 0) return ordinalTensMap[tens];
                        return `${cardinalTensMap[tens]} ${ordinalMap[ones]}`;
                    }

                    if (n < 1000) {
                        const hundreds = Math.floor(n / 100);
                        const rem = n % 100;
                        const hundStr = `${toCardinal(hundreds)} hundred`;
                        if (rem === 0) return `${hundStr}th`;
                        return `${hundStr} and ${numberToOrdinal(rem)}`;
                    }

                    if (n < 1000000) {
                        const thousands = Math.floor(n / 1000);
                        const rem = n % 1000;
                        const thousandStr = `${toCardinal(thousands)} thousand`;
                        if (rem === 0) return `${thousandStr}th`;
                        if (rem < 100) {
                            return `${thousandStr} and ${numberToOrdinal(rem)}`;
                        }
                        return `${thousandStr} ${numberToOrdinal(rem)}`;
                    }
                    return numStr;
                };

                // Convert ordinals like 1st, 2nd, 20th and handle optional possessives
                spokenText = spokenText.replace(/\b(\d+)(?:st|nd|rd|th)(['’]s)?\b/gi, (match, num, possessive) => {
                    const expanded = numberToOrdinal(num);
                    if (expanded === num) return match;
                    return possessive ? expanded + possessive : expanded;
                });

                // Temperature: Handle °C, deg C, degrees C, and Fahrenheit variants
                spokenText = spokenText.replace(/(\d)\s*(?:°|deg|degrees)\.?\s*C\b/gi, '$1 degrees Celsius');
                spokenText = spokenText.replace(/(\d)\s*(?:°|deg|degrees)\.?\s*F\b/gi, '$1 degrees Fahrenheit');

                // Handle negative numbers: hyphen or unicode minus
                spokenText = spokenText.replace(/(?:-|−)(\d+)\s*degrees (Celsius|Fahrenheit)/g, 'minus $1 degrees $2');

                // General math symbols (if they look like math context, e.g. surrounded by variables or numbers)
                // Equals sign
                spokenText = spokenText.replace(/(\s+=\s+)/g, ' equals ');
                // Plus sign in math
                spokenText = spokenText.replace(/(\w|\d)\s*\+\s*(\w|\d)/g, '$1 plus $2');
                // General minus sign (unicode)
                spokenText = spokenText.replace(/(\w|\d)\s*−\s*(\w|\d)/g, '$1 minus $2');

                // Chemical formulas
                spokenText = spokenText.replace(/\bCO2\b/g, 'carbon dioxide');

                // Dimensions: 20x20, 20 x 20, 20 cm x 8 cm
                spokenText = spokenText.replace(/\b(\d+(?:\.\d+)?)\s*([a-zA-Zµ°]+)?\s*[x×]\s*(\d+(?:\.\d+)?)\s*([a-zA-Zµ°]+)?\b/gi, (match, n1, u1, n2, u2) => {
                    // Avoid formatting hex numbers like 0x10
                    if (/^0x[0-9a-f]+/i.test(match)) return match;

                    let s = `${n1}`;
                    if (u1) s += ` ${u1}`;
                    s += ' by ';
                    s += `${n2}`;
                    if (u2) s += ` ${u2}`;
                    return s;
                });

                // Math spacing: handle 3xy, xy etc in math-like context (simple heuristic)
                // If we see a sequence of letter-letter or digit-letter that isn't a known unit
                spokenText = spokenText.replace(/\b(\d+)([a-z]{1,2})\b/gi, (match, n, v) => {
                    // Avoid units like 10cm, 5m, 10in, 10ft, 10s, 5h
                    const units = new Set(['cm', 'mm', 'km', 'kg', 'lb', 'oz', 'mj', 'kj', 'm', 'g', 'in', 'ft', 's', 'h', 'ms', 'μm']);
                    const lowerV = v.toLowerCase();
                    if (units.has(lowerV)) return match;
                    // Protect decades like 1940s, 80s
                    if (lowerV === 's' && (n.length === 4 || n.length === 2)) return match;

                    return `${n} ${v.split('').join(' ')}`;
                });

                // (Model names rule moved after power rule)

                // Power: squared and cubed (x2, y3, or with unicode)
                // (Moved after specialized units like m3, m2)

                // 1. Fix AD/BC Spacing
                spokenText = spokenText.replace(/\b(\d+)(AD|BC|BCE|CE)\b/gi, '$1 $2');

                // 1.1 Fix Decades (1940s -> nineteenfory-s)
                const decadeMap = {
                    "20": "twenties", "30": "thirties", "40": "forties", "50": "fifties",
                    "60": "sixties", "70": "seventies", "80": "eighties", "90": "nineties",
                    "00": "hundreds"
                };

                // Handle 2-digit decades optionally preceded by an apostrophe.
                // The "s" must be attached: "30 s" is a duration.
                spokenText = spokenText.replace(/(?<![\w.,])['’‘\u02BC]?(\d0)s\b/g, (match, d) => {
                    return decadeMap[d] ? decadeMap[d] : match;
                });

                // Handle 4-digit decades
                spokenText = spokenText.replace(/\b(\d{2})(\d0)s\b/g, (match, prefix, d) => {
                    if (prefix === '20' && d === '00') return 'two thousands';
                    const period = decadeMap[d];
                    if (!period) return match;
                    return `${prefix} ${period}`;
                });

                // 2. Fix Ratios
                spokenText = spokenText.replace(/\b(\d+):(\d)\b/g, '$1 to $2');

                // 3. Fix Cubic Meters
                spokenText = spokenText.replace(/kg\/m[3³]/gi, 'kilograms per cubic meter');
                spokenText = spokenText.replace(/\/m³/g, ' per cubic meter').replace(/\bm³/g, 'cubic meters');
                spokenText = spokenText.replace(/\b(\d+)\s*m3\b/gi, '$1 cubic meters');
                spokenText = spokenText.replace(/\bcfm\b/gi, 'cubic feet per minute');

                // 4. Fix Square Meters and Power
                // The whole unit or nothing: not "kwatts per square meter" for "kW/m²" (#354).
                const prefixes = { G: 'giga', M: 'mega', k: 'kilo', c: 'centi', m: 'milli' };
                spokenText = spokenText.replace(/(?<!\p{L})([GMkm]?)W\/m[2²]/gu,
                    (_match, prefix) => `${prefixes[prefix] || ''}watts per square meter`);
                spokenText = spokenText.replace(/kg\/m[2²]/g, 'kilograms per square meter');
                spokenText = spokenText.replace(/\/m²/g, ' per square meter').replace(/\bm²/g, 'square meters');
                spokenText = spokenText.replace(/\b(\d+)\s*m2\b/gi, '$1 square meters');

                // 5. Velocity
                spokenText = spokenText.replace(/(?<!\p{L})([kcm]?)m\/s\b/gu,
                    (_match, prefix) => `${prefixes[prefix] || ''}meters per second`);

                // Math Power (Refined): handle x2, y3 etc AFTER specialized units
                // Small letters only: "B2" and "A3" are names (#353).
                spokenText = spokenText.replace(/\b([xyzabc])2\b/g, '$1 squared');
                spokenText = spokenText.replace(/\b([xyzabc])3\b/g, '$1 cubed');
                spokenText = spokenText.replace(/([xyzabc])\s*²\b/gi, '$1 squared');
                spokenText = spokenText.replace(/([xyzabc])\s*³\b/gi, '$1 cubed');

                // Model names / Variables: handle o1, r1 etc
                // The ONNX voice reads "A4" itself: "A 4" could also be the article (#386).
                // Not in "A12-15", where the range rule below needs the number.
                spokenText = spokenText.replace(/\b([a-z])(\d+)\b(-\d)?/gi, (match, letter, digits, range = '') =>
                    (keepWordHyphens && letter === 'A' && !range ? match : `${letter} ${digits}${range}`));

                // --- Date Normalization Prep ---
                const monthMap = {
                    "Jan": "January", "Feb": "February", "Mar": "March", "Apr": "April",
                    "Jun": "June", "Jul": "July", "Aug": "August", "Sept": "September", "Sep": "September",
                    "Oct": "October", "Nov": "November", "Dec": "December",
                    "January": "January", "February": "February", "March": "March", "April": "April", "May": "May",
                    "June": "June", "July": "July", "August": "August", "September": "September",
                    "October": "October", "November": "November", "December": "December"
                };
                const months = [
                    "January", "February", "March", "April", "May", "June",
                    "July", "August", "September", "October", "November", "December"
                ];
                const spokenDate = (month, day, year) =>
                    `the ${numberToOrdinal(parseInt(day, 10))} of ${months[parseInt(month, 10) - 1]}, ${year}`;
                const fullMonthNames = Object.keys(monthMap).sort((a, b) => b.length - a.length).join('|');

                // Date normalization: 2023-12-25 -> the 25th of December, 2023
                // Must be BEFORE date range expansion (which catches 2023-12)

                spokenText = spokenText.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/gi, (match, year, month, day) => {
                    const m = parseInt(month, 10);
                    const d = parseInt(day, 10);
                    if (m < 1 || m > 12) return match;

                    const fullMonth = months[m - 1];

                    let ordinal = numberToOrdinal(day);
                    if (ordinal === day.toString()) {
                        // Fallback if numberToOrdinal fails or is missing specific case
                        if (d === 1 || d === 21 || d === 31) ordinal += "st";
                        else if (d === 2 || d === 22) ordinal += "nd";
                        else if (d === 3 || d === 23) ordinal += "rd";
                        else ordinal += "th";
                    }

                    return `the ${ordinal} of ${fullMonth}, ${year}`;
                });

                // Numeric Date: MM-DD-YYYY (US)
                // Like the ISO form above, must run before the range rule consumes "12-25".
                spokenText = spokenText.replace(/(?<!\d[/-])\b(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])-(\d{4})\b/g,
                    (match, m, d, year) => spokenDate(m, d, year));

                // Year Pronunciation: 1805 -> eighteen o five
                // Pattern: 1101-1909 (XX0X format, where middle is 0 and last is non-zero)
                // We typically say "eighteen o five".
                // We exclude 2005 (two thousand five) and 1005 (ten o five / one thousand and five).
                // Regex matches 11-19 followed by 0 followed by 1-9. Not the decimals of "0.1305" (#382).
                spokenText = spokenText.replace(/(?<!\d[.,])\b(1[1-9])0([1-9])\b/g, '$1 o $2');

                // Not a part of a phone number or a code: "555-123-4567", "CVE-2024-3094" (#352).
                const era = String.raw`(?:\s*(?:[Aa][Dd]|[Bb][Cc][Ee]?|[Cc][Ee]))?`;
                const rangeEnd = String.raw`((?:[Cc]a?\.)?\s*\d{1,4}${era})\b`;
                const dateRangeRegex = new RegExp(String.raw`(?<![\p{Lu}\d][-–])\b${rangeEnd}\s*[-–—]\s*${rangeEnd}(?![-–]\d)`, 'gu');

                spokenText = spokenText.replace(dateRangeRegex, (match, p1, p2) => {
                    const n1 = p1.match(/\d+/);
                    const n2 = p2.match(/\d+/);
                    if (n1 && n2) {
                        const y1 = n1[0];
                        const y2 = n2[0];
                        if (y1.length === 4 && y2.length < 4) {
                            const expandedY2 = y1.substring(0, y1.length - y2.length) + y2;
                            const expandedP2 = p2.replace(y2, expandedY2);
                            return `${p1} to ${expandedP2}`;
                        }
                    }
                    return `${p1} to ${p2}`;
                });

                // Numeric Date: MM/DD/YYYY (US) and DD.MM.YYYY (Euro)
                // After the range rule, which needs the digits of "12/25-12/31/2023".
                spokenText = spokenText.replace(/\b(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\/(\d{4})\b/g,
                    (match, m, d, year) => spokenDate(m, d, year));
                spokenText = spokenText.replace(/\b(0?[1-9]|[12]\d|3[01])\.(0?[1-9]|1[0-2])\.(\d{4})\b/g,
                    (match, d, m, year) => spokenDate(m, d, year));

                const ordinalRomanMap = {
                    "I": "first", "II": "second", "III": "third", "IV": "fourth", "V": "fifth", "VI": "sixth", "VII": "seventh", "VIII": "eighth", "IX": "ninth", "X": "tenth",
                    "XI": "eleventh", "XII": "twelfth", "XIII": "thirteenth", "XIV": "fourteenth", "XV": "fifteenth",
                    "XVI": "sixteenth", "XVII": "seventeenth", "XVIII": "eighteenth", "XIX": "nineteenth", "XX": "twentieth",
                    "XXI": "twenty-first", "XXII": "twenty-second", "XXIII": "twenty-third", "L": "fiftieth"
                };
                const cardinalRomanMap = {
                    "I": "one", "II": "two", "III": "three", "IV": "four", "V": "five", "VI": "six", "VII": "seven", "VIII": "eight", "IX": "nine", "X": "ten",
                    "XI": "eleven", "XII": "twelve", "XIII": "thirteen", "XIV": "fourteen", "XV": "fifteen",
                    "XVI": "sixteen", "XVII": "seventeen", "XVIII": "eighteen", "XIX": "nineteen", "XX": "twenty",
                    "XXI": "twenty-one", "XXII": "twenty-two", "XXIII": "twenty-three", "XXIV": "twenty-four", "XXV": "twenty-five",
                    "XXVI": "twenty-six", "XXVII": "twenty-seven", "XXVIII": "twenty-eight", "XXIX": "twenty-nine", "XXX": "thirty",
                    "L": "fifty"
                };

                const nonRegnalTriggers = new Set([
                    "Chapter", "Vol", "Volume", "Part", "Bk", "Book", "Level", "Stage", "Grade", "Phase",
                    "Section", "Class", "Type", "Model", "Mark", "Case", "Plate", "Fig", "Figure",
                    "No", "Number", "World", "War", "Apollo", "Saturn",
                    "Act", "Scene", "Article", "Title", "Table"
                ]);
                // Before a single letter, any other word leaves it alone: "Yesterday I", "Malcolm X" (#346).
                const rulerNames = new Set([
                    "Alexander", "Alfonso", "Benedict", "Catherine", "Charles", "Clement", "Constantine", "Darius",
                    "Edward", "Elizabeth", "Ferdinand", "Francis", "Frederick", "Friedrich", "George", "Gregory",
                    "Henry", "Innocent", "Ivan", "James", "Justinian", "Leo", "Leopold", "Louis", "Ludwig",
                    "Maximilian", "Napoleon", "Nicholas", "Otto", "Philip", "Pius", "Ptolemy", "Ramesses", "Rudolf",
                    "Wilhelm", "William", "Xerxes"
                ]);
                const regnalTitles = new Set([
                    "King", "Queen", "Pope", "Tsar", "Emperor", "Empress", "Prince", "Princess", "Saint",
                    "Archduke", "Duke", "Count", "Baron", "Lord", "Lady"
                ]);

                // Sort keys by length descending to match longest first (e.g. III before I)
                const sortedRomans = Object.keys(ordinalRomanMap).sort((a, b) => b.length - a.length).join('|');
                // Regex matches Name + Space + Roman + (optional list of separator+Roman) + optional suffix
                // IMPORTANT: Wrap sortedRomans in (?:) because it creates a "X|Y|Z" string, and we want quantifiers to apply to the whole group
                const romanRegex = new RegExp(`\\b([A-Z][a-z]+\\.?)\\s+((?:${sortedRomans})(?:(?:\\s*,\\s*|\\s+(?:and|&)\\s+)\\s*(?:${sortedRomans}))*)(['’]s)?\\b`, 'g');

                spokenText = spokenText.replace(romanRegex, (match, name, romSequence, suffix, offset, fullText) => {
                    // Check for Middle Initial pattern (e.g., "John V. Smith")
                    // If numeral is single letter, followed by dot, space, and capital letter.
                    // We check if the roman sequence is just one letter (e.g. "V", not "IV").
                    // romSequence might be "V" or "IV, V". We only care if it's a single token "V".
                    // But romSequence captures the roman part. 
                    // However, we need to access the "dot" which is NOT part of the match (unless suffix capture includes it? No, suffix is ['’]s).
                    // The regex uses lookahead or boundary? 
                    // Regex: \b([A-Z][a-z]+)\s+((?:${sortedRomans})...)(['’]s)?\b
                    // It ends at \b. "V." -> "V" matches, "." is a boundary.
                    // So we can check fullText[offset + match.length] for ".".

                    if (romSequence.length === 1 && fullText[offset + match.length] === '.') {
                        const after = fullText.slice(offset + match.length + 1);
                        if (/^\s+[A-Z]/.test(after)) {
                            return match;
                        }
                    }

                    const cleanName = name.replace(/\.$/, '');
                    const isNonRegnal = nonRegnalTriggers.has(cleanName) || nonRegnalTriggers.has(cleanName.replace(/s$/, '')); // Check singular too for "Chapters"

                    const preceding = fullText.substring(0, offset).trim();
                    const following = fullText.substring(offset + match.length).trim();
                    const [twoBefore, oneBefore] = [' ', ...preceding.split(/\s+/)].slice(-2);
                    const hasTitle = regnalTitles.has(oneBefore);
                    // "Emperor Franz Joseph I", "Peter I of Russia"
                    const isRuler = hasTitle || rulerNames.has(cleanName) || /^of (?:the )?[A-Z]/.test(following) ||
                        (regnalTitles.has(twoBefore) && /^[A-Z][a-z]+$/.test(oneBefore));
                    // A list ("Charles I, II and III") and longer numerals ("Henry VIII") are never words.
                    if (romSequence.length === 1 && !isNonRegnal && !isRuler) return match;
                    if (romSequence === 'I' && !suffix && !isNonRegnal && !hasTitle) {
                        if (/\b(?:the|a|an)$/i.test(preceding)) return match;
                        // "Charles I know well": the pronoun, also after a name of rulers.
                        if (/^(?:am|know|knew|think|thought|saw|see|say|said|went|go|believe|believed|felt|feel|hope|hoped|wish|wished)\b/i.test(following)) return match;
                    }
                    // "No I don't" and "No. I don't" have no abbreviation of "number".
                    if (romSequence === 'I' && cleanName === 'No' && (name === 'No' || /^['’a-z]/i.test(following))) return match;

                    // Process the sequence. Replace only the Roman numerals in the sequence.
                    // Also normalize '&' to 'and' within the sequence
                    const innerRegex = new RegExp(`\\b(?:${sortedRomans})\\b|&`, 'g');

                    if (isNonRegnal) {
                        // Use Cardinal map for non-regnal triggers
                        const normalizedSequence = romSequence.replace(innerRegex, (rMatch) => {
                            return cardinalRomanMap[rMatch] || rMatch;
                        });
                        return `${name} ${normalizedSequence}${suffix || ''}`;
                    } else {
                        // Use Ordinal map for regnal checks (default)
                        const normalizedSequence = romSequence.replace(innerRegex, (rMatch) => {
                            if (rMatch === '&') return 'and';
                            return `the ${ordinalRomanMap[rMatch]}`;
                        });
                        return `${name} ${normalizedSequence}${suffix || ''}`;
                    }
                });

                // Global fallback for standalone Roman numerals (multi-letter only to avoid pronouns)
                // Exclude I, V, X, L, M, C, D single letters.
                // Regex for multi-letter Roman numerals using our keys (length > 1)
                const multiLetterRomans = Object.keys(cardinalRomanMap).filter(k => k.length > 1).sort((a, b) => b.length - a.length).join('|');
                // Regex: Match word boundary, Roman, word boundary. (No suffix handling here mostly, or simple)
                spokenText = spokenText.replace(new RegExp(`\\b(${multiLetterRomans})(['’]s)?\\b`, 'g'), (match, rom, suffix) => {
                    const val = cardinalRomanMap[rom];
                    return val ? `${val}${suffix || ''}` : match;
                });

                // Before the plural rule below, which leaves a "Vs" of its own ("TVs" -> "T Vs").
                spokenText = spokenText.replace(/\bVs\b\.?/g, 'versus');

                // Acronyms with plural or possessive 's' (LMs, LLMs, MIT’s) — after contractions (#7/#8).
                // Plural suffix stays glued to the last letter ("M M Cs"); possessive keeps a space ("M M C 's").
                spokenText = spokenText.replace(
                    new RegExp(`\\b([A-Z]{2,})(${APOSTROPHE_CLASS}s|s)\\b`, 'g'),
                    (match, acronym, suffix) => formatInitialismWithSuffix(acronym, suffix)
                );

                // Numeric Month Day: MM/DD. "2/3" and "8/10" are fractions and ratings (#349), so it takes two
                // digits on both sides ("02/05"), a date word, the other end of a range of dates, or "9/11".
                // Not a part of an address ("/2024/05/12/").
                spokenText = spokenText.replace(/(?<![\d/])(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\b(?!\/|\s*(?:of|inch(?:es)?)\b|\s?["″])/g, (match, month, day, offset, fullText) => {
                    const before = fullText.slice(0, offset);
                    const after = fullText.slice(offset + match.length);
                    // "until 3/4 full", but "until 7/4" and "until 4/15"
                    const isFraction = Number(month) < Number(day) && /^(?:[2-5]|8|10)$/.test(day) && /^ (?!(?:and|at|or)\b)[a-z]/.test(after);
                    const isDate = match === '9/11' || (match.length === 5 && match !== '10/10') ||
                        /\b(?:on|since|due|dated|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day),?\s$/i.test(before) ||
                        (!isFraction && /\b(?:until|till)\s$/i.test(before)) || /^ to the [a-z ]+ of [A-Z]/.test(after);
                    return isDate ? `${months[month - 1]} ${numberToOrdinal(Number(day))}` : match;
                });

                // Date normalization: 22 June 1915 or 22 Jan 1915

                // Date normalization: December 25, 2023 or Dec 25, 2023 -> the 25th of December, 2023
                // Must be BEFORE "Month. Day" rule
                const dateMDYRegex = new RegExp(`\\b(${fullMonthNames})\\.?\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, 'gi');
                spokenText = spokenText.replace(dateMDYRegex, (match, month, day, year) => {
                    const d = parseInt(day, 10);
                    const ordinal = numberToOrdinal(d);
                    const key = month.charAt(0).toUpperCase() + month.slice(1).toLowerCase();
                    const fullMonth = monthMap[key] || key;
                    return `the ${ordinal} of ${fullMonth}, ${year}`;
                });

                const dateDMYRegex = new RegExp(`\\b(\\d{1,2})\\s+(${fullMonthNames})\\.?\\s+(\\d{4})\\b`, 'gi');
                spokenText = spokenText.replace(dateDMYRegex, (match, day, month, year) => {
                    const d = parseInt(day, 10);
                    const ordinal = numberToOrdinal(d);
                    const fullMonth = monthMap[month.charAt(0).toUpperCase() + month.slice(1).toLowerCase()] || month;
                    return `the ${ordinal} of ${fullMonth}, ${year}`;
                });

                // Date normalization: February 5 or February 5 and 25 or February 5, 10, and 15
                // Handles full month names and abbreviations (with optional dots)
                // We use a fairly complex regex to capture lists.
                // Not "In June 2.5 million", "March 25%" or "August 10,000 people" (#381).
                const notDay = '(?!\\.\\d|,\\d{3}\\b|\\s*%|\\s+(?:per\\s?cent|hundred|thousand|[mbtr]+illion)\\b)';
                const monthDayPlusRegex = new RegExp(`\\b(${fullMonthNames})\\.?\\s+(\\d{1,2})(?:(?:\\s*,\\s*(\\d{1,2}))*(?:\\s*,?\\s*(?:and|&)\\s*(\\d{1,2})))?\\b${notDay}(?!\\s*,?\\s*\\d{4}\\b)`, 'gi');
                spokenText = spokenText.replace(monthDayPlusRegex, (match, month, d1, ...rest) => {
                    if (/^(?:may|march)$/.test(month)) return match; // "Protesters march 5 miles" (#355)
                    // Extract all days. The rest array contains captures for optional groups.
                    // Due to how regex captures work with groups (...)*, it's easier to just re-scan or split the match suffix.
                    const key = month.charAt(0).toUpperCase() + month.slice(1).toLowerCase();
                    const fullMonth = monthMap[key] || key;

                    // Re-extracting digits from the whole match to be safe and handle long lists
                    const days = match.match(/\d{1,2}/g);
                    if (!days) return match;

                    const ordinals = days.map(d => numberToOrdinal(parseInt(d, 10)));
                    if (ordinals.length === 1) return `${fullMonth} ${ordinals[0]}`;
                    if (ordinals.length === 2) return `${fullMonth} ${ordinals[0]} and ${ordinals[1]}`;

                    const last = ordinals.pop();
                    return `${fullMonth} ${ordinals.join(', ')}, and ${last}`;
                });

                // Date normalization: 5 February [2024]
                // handles "the 5th of February"
                // Lookahead (?!\\s*,?\\s*\\d{4}\\b) ensures we don't double-process dates with years
                const dayMonthRegex = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${fullMonthNames})\\.?\\b(?!\\s*,?\\s*\\d{4}\\b)`, 'gi');
                spokenText = spokenText.replace(dayMonthRegex, (match, day, month) => {
                    const d = parseInt(day, 10);
                    if (d < 1 || d > 31) return match;
                    if (/^(?:may|march)$/.test(month) && !/\sof\s/i.test(match)) return match; // "Up to 20 may attend" (#355)
                    const key = month.charAt(0).toUpperCase() + month.slice(1).toLowerCase();
                    const fullMonth = monthMap[key] || key;
                    return `the ${numberToOrdinal(d)} of ${fullMonth}`;
                });

                spokenText = spokenText.replace(keepWordHyphens
                    ? /(?<=[\p{L}\p{N}.])-(?=[\p{N}.])|(?<=[\p{N}.])-(?=\p{L})/gu
                    : /(?<=[\p{L}\p{N}.])-(?=[\p{L}\p{N}.])/gu, ' ');
                spokenText = spokenText.replace(/(?<!\d[.,])\b(\d)000\b/g, '$1 thousand');
                spokenText = spokenText.replace(/(?<!\d[.,])\b(\d{2})00\b/g, '$1 hundred');

                // "fig", "c", "d" and "trans" can also end a sentence (#356). The numeral of "fig. IV" is a word by now.
                const numeral = Object.values(cardinalRomanMap).join('|');
                const dated = `\\d|(?:${fullMonthNames})\\b\\.?\\s+\\d`; // "1550", "March 1849"
                const abbrevMap = [
                    { regex: /\be\.?g\./gi, replacement: "for example" },
                    { regex: /\bi\.?e\./gi, replacement: "that is" },
                    { regex: /\bcf\./gi, replacement: "compare" },
                    { regex: /\bviz\./gi, replacement: "namely" },
                    { regex: /\bet\s+al\./gi, replacement: "and others" },
                    { regex: /\bibid\./gi, replacement: "ibidem" },
                    // Small letters: "FL.", "CA." and "SC." are states, and "B.Sc." is a degree (#380).
                    { regex: /\bfl\.(?!\s*oz\b)/g, replacement: "flourished" },
                    // Not the software names "VS"/"VSCode". "Vs" was expanded above.
                    { regex: /\bvs\b\.?|\bVS\./g, replacement: "versus" },
                    // "SPAIN VS ITALY", but not "NEW VS CODE UPDATE" (#342).
                    { regex: /(?<=\b[A-Z\d]+["”')]? )VS(?= ["“'(]?(?!CODE\b)(?:[A-Z]{2,}|[A-Z]\b))/g, replacement: "versus" },
                    { regex: /\bv\./g, replacement: "versus" }, // Lowercase v. only, avoids "John V. Smith"
                    { regex: /\betc\./gi, replacement: "et cetera" },
                    { regex: /\bapprox\./gi, replacement: "approximately" },
                    { regex: /\bvol\./gi, replacement: "Volume" },
                    { regex: /\bch\./gi, replacement: "Chapter" },
                    { regex: new RegExp(`\\bF(?:ig|IG)\\.|\\bfig\\.(?=\\s*(?:\\d|[A-Z]\\s?\\d|(?:${numeral})\\b))`, 'g'), replacement: "Figure" },
                    { regex: /\b[Ee]q\.(?=\s*[([]?(?:[A-Z]\s?)?\.?\d)/g, replacement: "Equation" },
                    { regex: /\bJr\b\.?/g, replacement: "Junior" },
                    { regex: /\bSr\b\.?/g, replacement: "Senior" },
                    { regex: new RegExp(`\\bc\\.(?=\\s*(?:${dated}|(?:AD|the|early|mid|late|[a-z]+(?:[ -][a-z]+)? century)\\b))`, 'g'), replacement: "circa" },
                    { regex: /\bca\.|\bCa\.(?=\s*\d{1,4}\b)/g, replacement: "circa" },
                    { regex: new RegExp(`\\bd\\.(?=\\s*(?:${dated}|(?:AD|the|circa|ca)\\b))|(?<=\\()d\\.(?=\\s*[A-Z])`, 'g'), replacement: "died" },
                    // "(ed. Smith)", but not "2nd ed." or "special ed."
                    { regex: /(?<=[([,;]\s*)ed\.(?:\s+by\b)?(?=\s+(?!(?:The|An?)\s)[A-Z])/g, replacement: "edited by" },
                    // "Trans." after a sentence stands in a bibliography.
                    { regex: /(?:(?<=^|[([,;]\s*)[Tt]|(?<=[.!?]["”’)]?\s+)T)rans\.(?:\s+by\b)?(?=\s+[A-Z])/g, replacement: "translated by" },
                    { regex: /\brec\./gi, replacement: "recensuit" },
                    { regex: /(?<!\.)\bsc\./g, replacement: "namely" },
                    { regex: /\bn\./g, replacement: "note" },
                    { regex: /\bno\.\s*(?=\d)/gi, replacement: "Number " },
                    { regex: /\bpp\./gi, replacement: "pages" },
                    { regex: /\bp\.\s*(?=\d)/gi, replacement: "page " }
                ];

                for (const item of abbrevMap) {
                    spokenText = spokenText.replace(item.regex, item.replacement);
                }

                const dayMap = {
                    "Sun": "Sunday", "Mon": "Monday", "Tue": "Tuesday", "Tues": "Tuesday",
                    "Wed": "Wednesday", "Thu": "Thursday", "Thurs": "Thursday",
                    "Fri": "Friday", "Sat": "Saturday"
                };
                // Capitalised only, and not "the Sun.": "sun.", "sat." and "wed." are ordinary words.
                spokenText = spokenText.replace(/\b((?<!\b[Tt]he )Sun|Mon|Tues?|Wed|Thurs?|Fri|Sat)\./g, (match, d1) => dayMap[d1]);


                spokenText = spokenText.replace(/\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\./gi, (match, m1) => {
                    const key = m1.charAt(0).toUpperCase() + m1.slice(1).toLowerCase();
                    return monthMap[key] ? monthMap[key] : match;
                });

                spokenText = spokenText.replace(/(?<![\d.]|\/)\b(\d+)\s*[\/\u2044]\s*([1-9]\d*)(?:rds|ths|nds|st)?\b(?!\/)/gi, (match, n, d, offset, fullText) => {
                    const num = parseInt(n, 10);
                    const den = parseInt(d, 10);
                    const isFractionSlash = match.includes('\u2044');
                    const hasSpaces = match.includes(' ');

                    if (!isFractionSlash && !hasSpaces) {
                        const safeDenoms = [2, 3, 4, 5, 8, 10, 100];
                        if (!safeDenoms.includes(den)) return match;
                        const isPart = /^\s+of\b/i.test(fullText.slice(offset + match.length));
                        const hasEnding = /[a-z]$/i.test(match); // "9/10ths"
                        if (!hasEnding && (num === den || ((den === 10 || den === 100) && num !== 1 && !isPart))) return `${n} out of ${d}`;
                    }

                    const ordinal = DENOMINATORS[den] || `${d}th`;
                    if (num === 1) return `${n} ${ordinal}`;
                    return `${n} ${den === 2 ? 'halves' : `${ordinal}s`}`;
                });

                const romanMap = {
                    "II": "two", "III": "three", "IV": "four", "VI": "six", "VII": "seven", "VIII": "eight", "IX": "nine",
                    "XI": "eleven", "XII": "twelve", "XIII": "thirteen", "XIV": "fourteen", "XV": "fifteen",
                    "XVI": "sixteen", "XVII": "seventeen", "XVIII": "eighteen", "XIX": "nineteen", "XX": "twenty",
                    "XXI": "twenty-one", "XXII": "twenty-two", "XXIII": "twenty-three", "XXIV": "twenty-four", "XXV": "twenty-five",
                    "XXVI": "twenty-six", "XXVII": "twenty-seven", "XXVIII": "twenty-eight", "XXIX": "twenty-nine", "XXX": "thirty"
                };
                spokenText = spokenText.replace(/\b(II|III|IV|VI|VII|VIII|IX|XI|XII|XIII|XIV|XV|XVI|XVII|XVIII|XIX|XX|XXI|XXII|XXIII|XXIV|XXV|XXVI|XXVII|XXVIII|XXIX|XXX)([a-e])?\b/g, (match, rom, suffix) => {
                    const num = romanMap[rom];
                    if (!num) return match;
                    return suffix ? `${num} ${suffix}` : num;
                });

                spokenText = spokenText.replace(/\b(\d+)\s*″/g, '$1 inches');
                spokenText = spokenText.replace(/\b(\d+)\s*′/g, '$1 feet');
                // (Manual protections merged into unitMap below)
                // Improved inches disambiguation: only if preceded by number and optionally followed by period or x/by
                // Improved inches disambiguation: only if preceded by number and optionally followed by period
                spokenText = spokenText.replace(/\b(\d+)\s*in\.?(?![a-zA-Z0-9])/gi, (match, num, offset, fullText) => {
                    const isExplicit = match.endsWith('.');
                    // Use a lookahead heuristic for the following text
                    const following = fullText.substring(offset + match.length).trim();
                    const startsWithUpper = /^[A-Z]/.test(following);
                    const isYear = /^(1[89]|20)\d{2}$/.test(num);

                    if (isExplicit) return `${num} inches`;

                    // If not explicit "in.", be cautious
                    // Avoid years (1800-2099) and followed by Capitalized words (likely Location/Entity)
                    if (isYear || startsWithUpper) return match;

                    // Without a dot, "in" is a preposition ("1 in 10", "5 in total")
                    // when a word or number follows, other than the "x"/"by" of a dimension.
                    // Private-use characters stand for words from the user's dictionary.
                    if (/^(?!(?:x|by)\b)[\p{L}\p{N}\uE000-\uF8FF]/u.test(following)) return match;

                    return `${num} inches`;
                });

                const unitMap = {
                    "cm": "centimeters", "mm": "millimeters", "km": "kilometers",
                    "kg": "kilograms", "lb": "pounds", "oz": "ounces",
                    "MJ": "megajoules", "mJ": "millijoules", "mj": "millijoules", "kJ": "kilojoules", "kj": "kilojoules",
                    "m": "meters", "g": "grams",
                    "μm": "micrometers", "\u00B5m": "micrometers", // Support both Greek Mu and Micro Sign
                    "mW": "milliwatts", "MW": "megawatts", "kW": "kilowatts", "kw": "kilowatts", "W": "watts", "w": "watts",
                    "Ω": "ohms"
                };

                // Construct regex dynamically from keys to ensure all variations are caught
                // We no longer use 'i' flag to distinguish between MW and mW
                const units = Object.keys(unitMap).sort((a, b) => b.length - a.length).join('|');
                const unitRegex = new RegExp(`\\b(\\d+)\\s*(${units})\\b`, 'g');

                spokenText = spokenText.replace(unitRegex, (match, num, unit, offset, fullText) => {
                    let fullUnit = unitMap[unit];

                    // Fallback for case variation logic if needed
                    if (!fullUnit) {
                        const lowerKey = unit.toLowerCase();
                        const key = Object.keys(unitMap).find(k => k.toLowerCase() === lowerKey);
                        if (key) fullUnit = unitMap[key];
                    }

                    let outUnit = fullUnit || unit;
                    // "1 kg", but not "2.1 kg" or "1,001 kg" (#383)
                    const isOne = parseInt(num) === 1 && !/\d[.,]$/.test(fullText.slice(0, offset));
                    if (isOne && outUnit.endsWith('s')) {
                        outUnit = outUnit.slice(0, -1);
                    }
                    return `${num} ${outUnit}`;
                });




                // --- User pronunciation dictionary (#200): put the replacements in ---
                spokenText = pronunciations.restore(spokenText);

                // --- Transliteration (after specialized normalization, to preserve symbols like μ, °) ---
                // Before phonetic expansion, so Cyrillic "Живот" and Latin "Život" are spoken alike.
                if (window.transliterate) {
                    spokenText = window.transliterate(spokenText);
                }

                // Not for a voice that looks words up: "façade" is in its dictionary, "fachade" is not.
                if (!keepAccents) spokenText = expandAccents(spokenText);

                // Final cleanup: collapse multiple spaces and trim
                spokenText = spokenText.replace(/\s+/g, ' ').trim();

                const sentenceObj = {
                    index: globalIndex++,
                    text: spokenText,
                    // Scroll matching must use source-page wording, not TTS
                    // normalization (e.g. "5 kg" -> "five kilograms").
                    sourceText: plainText.slice(seg.index, seg.end).trim(),
                    sourceBlockText: plainText.trim(),
                    html: htmlFragment,
                    blockIndex: blockIndex
                };
                sentences.push(sentenceObj);
                paraSentences.push(sentenceObj);
            }

            if (paraSentences.length > 0) {
                renderData.push(renderBlockFor(block, { sentences: paraSentences }));
            }
        }
    });

    return { sentences, renderData, skippedCount, skippedByRule };
}
