/**
 * Numbers as US English words for the ONNX voice (#213): "1,234" becomes "one
 * thousand two hundred thirty four". Every rule is plain spelling, no guess.
 */
const SMALL = ('zero one two three four five six seven eight nine ten eleven twelve thirteen ' +
    'fourteen fifteen sixteen seventeen eighteen nineteen').split(' ');
const TENS = '- - twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const SCALES = ['', 'thousand', 'million', 'billion', 'trillion'];
const ORDINALS = Object.freeze({
    one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth',
    nine: 'ninth', twelve: 'twelfth',
});
/** One, more than one, and the same for the hundredth part. */
const CURRENCIES = Object.freeze({
    $: ['dollar', 'dollars', 'cent', 'cents'],
    '€': ['euro', 'euros', 'cent', 'cents'],
    '£': ['pound', 'pounds', 'penny', 'pence'],
    '¥': ['yen', 'yen'],
});
const SHORT_SCALES = Object.freeze({ k: 'thousand', m: 'million', bn: 'billion' });

const NUMBER = /'?([-−]?)([$€£¥]?)(\d{1,3}(?:[,\u00a0\u202f]\d{3})+(?!\d)|\d+)((?:\.\d+)*)/y;
const DECADE = /^'\d0s\b/;
const TIME = /^:([0-5]\d)(?::([0-5]\d))?(?![\d:])/;
/** "am", "a.m." and "a m", which text-processor.js makes of "9am". */
const HALF_OF_DAY = /^\s?([ap])\.?\s?m\b/i;
const SCALE = /^(?:\s?(hundred|thousand|million|billion|trillion)|(k|m|bn))\b/i;

function belowHundred(value) {
    if (value < 20) return [SMALL[value]];
    const ones = value % 10;
    return [TENS[Math.floor(value / 10)], ...(ones ? [SMALL[ones]] : [])];
}

function belowThousand(value) {
    const rest = value % 100;
    if (value < 100) return belowHundred(value);
    return [SMALL[Math.floor(value / 100)], 'hundred', ...(rest ? belowHundred(rest) : [])];
}

const digitByDigit = digits => Array.from(digits, digit => SMALL[digit]);

/** Digits without separators. Longer ones, or with a zero in front, are codes. */
function integerWords(digits) {
    if (digits.length > 15 || /^0\d/.test(digits)) return digitByDigit(digits);
    if (Number(digits) === 0) return ['zero'];
    const groups = [];
    for (let end = digits.length; end > 0; end -= 3) {
        groups.unshift(Number(digits.slice(Math.max(0, end - 3), end)));
    }
    return groups.flatMap((group, index) => (group
        ? [...belowThousand(group), SCALES[groups.length - 1 - index]].filter(Boolean) : []));
}

/** "1984" is "nineteen eighty four", also when it is not a year. */
function fourDigitWords(digits) {
    const pair = digits.slice(2);
    if (!/^(?:1[1-9]|20[1-9])/.test(digits)) return integerWords(digits);
    const century = belowHundred(Number(digits.slice(0, 2)));
    if (pair === '00') return [...century, 'hundred'];
    return [...century, ...(pair[0] === '0' ? ['oh'] : []), ...belowHundred(Number(pair))];
}

function moneyWords(currency, digits, decimals, rest) {
    const [one, many, smallOne, smallMany] = CURRENCIES[currency];
    const scale = SCALE.exec(rest);
    if (!scale && smallOne && /^\.\d\d$/.test(decimals)) {
        const small = Number(decimals.slice(1));
        const main = Number(digits) || !small
            ? [...integerWords(digits), Number(digits) === 1 ? one : many] : [];
        const part = small ? [...belowHundred(small), small === 1 ? smallOne : smallMany] : [];
        return { words: [...main, ...(main.length && part.length ? ['and'] : []), ...part], used: 0 };
    }
    const size = scale ? [(scale[1] || SHORT_SCALES[scale[2].toLowerCase()]).toLowerCase()] : [];
    return {
        words: [...integerWords(digits), ...decimalWords(decimals), ...size,
            digits === '1' && !decimals && !scale ? one : many],
        used: scale?.[0].length || 0,
    };
}

function decimalWords(decimals) {
    return decimals.split('.').slice(1).flatMap(part => ['point', ...digitByDigit(part)]);
}

function timeWords(hour, [, minutes, seconds], rest) {
    const words = integerWords(String(Number(hour)));
    if (minutes === '00' && !seconds) {
        if (HALF_OF_DAY.test(rest)) return words;
        return [...words, hour > 0 && hour <= 12 ? "o'clock" : 'hundred'];
    }
    for (const part of [minutes, seconds].filter(Boolean)) {
        words.push(...(part[0] === '0' ? ['oh'] : []), ...belowHundred(Number(part)));
    }
    return words;
}

function ordinalWords(words) {
    const last = words[words.length - 1];
    return [...words.slice(0, -1), ORDINALS[last] || last.replace(/y$/, 'ie') + 'th'];
}

/** What a sign or letters right after the number add to its words. */
function withEnding(words, isWhole, rest) {
    const [ordinal] = (isWhole && /^(?:st|nd|rd|th)\b/i.exec(rest)) || [];
    if (ordinal) return { words: ordinalWords(words), used: ordinal.length };
    if (isWhole && /^s\b/.test(rest)) return { words, used: 1, plural: true };
    const [percent] = /^\s?%/.exec(rest) || [];
    if (percent) return { words: [...words, 'percent'], used: percent.length };
    const degrees = /^\s?°(?:\s?([CF])\b)?/.exec(rest);
    if (degrees) {
        const unit = { C: ['celsius'], F: ['fahrenheit'] }[degrees[1]] || [];
        return { words: [...words, 'degrees', ...unit], used: degrees[0].length };
    }
    return { words, used: 0 };
}

function amountWords(currency, digits, decimals, rest) {
    if (currency) return moneyWords(currency, digits, decimals, rest);
    const time = !decimals && Number(digits) <= 24 && digits.length < 3 && TIME.exec(rest);
    if (time) {
        return { words: timeWords(digits, time, rest.slice(time[0].length)), used: time[0].length };
    }
    const words = digits.length === 4 && !decimals ? fourDigitWords(digits) : integerWords(digits);
    return withEnding([...words, ...decimalWords(decimals)], !decimals, rest);
}

/**
 * The number at `offset`, with what belongs to it: currency, percent, time.
 * Letters that are spoken by name ("p.m.") are capitals.
 * @returns {{ words: string[], length: number, plural: boolean } | null}
 *   plural: the last word has an -s, as in "1990s"
 */
export function readNumber(text, offset) {
    NUMBER.lastIndex = offset;
    const match = NUMBER.exec(text);
    if (!match) return null;
    const [whole, sign, currency, grouped, decimals] = match;
    if (whole[0] === "'" && !DECADE.test(text.slice(offset, offset + 4))) return null;
    const digits = grouped.replace(/\D/g, '');
    let end = offset + whole.length;
    const isGrouped = grouped !== digits;
    const amount = isGrouped && !currency
        ? withEnding([...integerWords(digits), ...decimalWords(decimals)], !decimals, text.slice(end))
        : amountWords(currency, digits, decimals, text.slice(end));
    end += amount.used;
    const words = [...(sign ? ['minus'] : []), ...amount.words];
    const half = HALF_OF_DAY.exec(text.slice(end));
    if (half && !decimals && Number(digits) <= 12) {
        words.push(half[1].toUpperCase(), 'M');
        end += half[0].length;
    }
    // "1914-1918" and "50/50", but in "10-year" the hyphen has no sound.
    const [joint] = /^(?:[-–/](?=[$€£¥]?\d)|-(?=[a-z]))/i.exec(text.slice(end)) || [];
    if (joint) {
        if (!/[a-z]/i.test(text[end + 1])) words.push(joint === '/' ? 'slash' : 'to');
        end++;
    }
    // "2026's" and "1990's" sound like a plural.
    const hasSuffix = /^'s\b/.test(text.slice(end));
    if (hasSuffix) end += 2;
    return { words, length: end - offset, plural: hasSuffix || amount.plural === true };
}
