/**
 * Numbers, amounts, units, dates and times for a Spanish, French, Italian or Portuguese
 * voice (#447). The voices read plain numbers well, so digits stay. What can mean two
 * things, as "1,500" and "03/04/26", stays as it is written.
 */

const UNITS = ['km', 'm', 'cm', 'mm', 'kg', 'g', 'l', 'h', 'min', '°C', '°F'];
const CURRENCIES = ['€', '$', '£', '¥', 'R$'];

/**
 * one, more: a single one of each of UNITS, and the word after any other number.
 * currency, currencies, cent, cents: the same for CURRENCIES. The yen has no cents.
 */
const LANGUAGES = Object.freeze({
    e: {
        decimal: 'coma', minus: 'menos',
        months: 'enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre',
        date: (day, month, year) => `${day} de ${month} de ${year}`,
        currency: 'un euro, un dólar, una libra, un yen',
        currencies: 'euros, dólares, libras, yenes',
        cent: 'un céntimo, un centavo, un penique, ',
        cents: 'céntimos, centavos, peniques, ',
        and: 'con', of: noun => `de ${noun}`,
        thousand: 'mil', millions: String.raw`mil\s+millones|mill[oó]n(?:es)?|bill[oó]n(?:es)?`,
        one: 'un kilómetro, un metro, un centímetro, un milímetro, un kilogramo, un gramo, ' +
            'un litro, una hora, un minuto, un grado Celsius, un grado Fahrenheit',
        more: 'kilómetros, metros, centímetros, milímetros, kilogramos, gramos, ' +
            'litros, horas, minutos, grados Celsius, grados Fahrenheit',
        square: ['cuadrado', 'cuadrados'], cubic: ['cúbico', 'cúbicos'], per: { h: 'por hora', s: 'por segundo' },
        time: (hours, minutes) => `${hours} ${minutes}`,
    },
    f: {
        decimal: 'virgule', minus: 'moins',
        months: 'janvier février mars avril mai juin juillet août septembre octobre novembre décembre',
        date: (day, month, year) => `${day === '1' ? '1er' : day} ${month} ${year}`,
        currency: 'un euro, un dollar, une livre, un yen',
        currencies: 'euros, dollars, livres, yens',
        cent: 'un centime, un cent, un penny, ',
        cents: 'centimes, cents, pence, ',
        and: 'et', of: noun => (/^[aeiou]/.test(noun) ? `d'${noun}` : `de ${noun}`),
        thousand: 'mille', millions: 'millions?|milliards?|billions?',
        one: 'un kilomètre, un mètre, un centimètre, un millimètre, un kilogramme, un gramme, ' +
            'un litre, une heure, une minute, un degré Celsius, un degré Fahrenheit',
        more: 'kilomètres, mètres, centimètres, millimètres, kilogrammes, grammes, ' +
            'litres, heures, minutes, degrés Celsius, degrés Fahrenheit',
        square: ['carré', 'carrés'], cubic: ['cube', 'cubes'], per: { h: 'par heure', s: 'par seconde' },
        time: (hours, minutes) => `${hours} ${minutes}`,
    },
    i: {
        decimal: 'virgola', minus: 'meno',
        months: 'gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre',
        date: (day, month, year) => `${day === '1' ? 'primo' : day} ${month} ${year}`,
        currency: 'un euro, un dollaro, una sterlina, un yen',
        currencies: 'euro, dollari, sterline, yen',
        cent: 'un centesimo, un centesimo, un penny, ',
        cents: 'centesimi, centesimi, penny, ',
        and: 'e', of: noun => `di ${noun}`,
        thousand: 'mila', millions: String.raw`milion[ei]|miliard[oi]`,
        one: "un chilometro, un metro, un centimetro, un millimetro, un chilogrammo, un grammo, " +
            "un litro, un'ora, un minuto, un grado Celsius, un grado Fahrenheit",
        more: 'chilometri, metri, centimetri, millimetri, chilogrammi, grammi, ' +
            'litri, ore, minuti, gradi Celsius, gradi Fahrenheit',
        square: ['quadrato', 'quadrati'], cubic: ['cubo', 'cubi'], per: { h: "all'ora", s: 'al secondo' },
        time: (hours, minutes) => `${hours} e ${minutes}`,
    },
    p: {
        decimal: 'vírgula', minus: 'menos', two: 'duas',
        months: 'janeiro fevereiro março abril maio junho julho agosto setembro outubro novembro dezembro',
        date: (day, month, year) => `${day === '1' ? '1º' : day} de ${month} de ${year}`,
        currency: 'um euro, um dólar, uma libra, um iene, um real',
        currencies: 'euros, dólares, libras, ienes, reais',
        cent: 'um centavo, um centavo, um pêni, , um centavo',
        cents: 'centavos, centavos, pence, , centavos',
        and: 'e', of: noun => `de ${noun}`,
        thousand: 'mil', millions: 'milh(?:ão|ões)|bilh(?:ão|ões)|trilh(?:ão|ões)|mil\\s+milhões|mi|bi|tri',
        short: { mi: 'milhões', bi: 'bilhões', tri: 'trilhões' },
        one: 'um quilômetro, um metro, um centímetro, um milímetro, um quilograma, um grama, ' +
            'um litro, uma hora, um minuto, um grau Celsius, um grau Fahrenheit',
        more: 'quilômetros, metros, centímetros, milímetros, quilogramas, gramas, ' +
            'litros, horas, minutos, graus Celsius, graus Fahrenheit',
        square: ['quadrado', 'quadrados'], cubic: ['cúbico', 'cúbicos'], per: { h: 'por hora', s: 'por segundo' },
        time: (hours, minutes) => `${hours} e ${minutes}`,
    },
});

const SPACE = String.raw`[ \u00a0\u202f]`;
/** Not inside a word, a longer number, a path or a version. */
const START = String.raw`(?<![\p{L}\p{N}/]|\d[.,:])`;
const END = String.raw`(?![\p{L}\p{N}/²³]|[.,:]\d)`;
/** No amount has three decimals, so these are always thousands: "1.500", "1,500" and "1 500". */
const AMOUNT = String.raw`[1-9]\d{0,2}(?:([.,]|${SPACE})\d{3})(?:\1\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
/** "1.234e-5" and "1,5e3" stay as they are. */
const NO_EXPONENT = String.raw`(?!e[-+−]?\d)`;
const THOUSANDS = new RegExp(String.raw`${START}[1-9]\d{0,2}(?:(?:\.\d{3})+|(?:[\u00a0\u202f]\d{3})+)${NO_EXPONENT}(?=,\d+(?!\d)${NO_EXPONENT}|(?!${SPACE}?\d|[.,:]\d))`, 'giu');
const IP_ADDRESS = /^[12]?\d?\d(?:\.[12]?\d?\d){3}$/;
/** "3,5", but not the list "1,2,3", and not "1,500", which can be a thousand. */
const DECIMALS = new RegExp(String.raw`${START}(\d+),(\d+)(?![.,]?\d)${NO_EXPONENT}`, 'giu');
const DATE = new RegExp(String.raw`${START}(0?[1-9]|[12]\d|3[01])([/.-])(0?[1-9]|1[0-2])\2([12]\d{3})(?![\p{L}\p{N}]|[/.-]\d)`, 'gu');
const TIME = new RegExp(String.raw`${START}([01]?\d|2[0-4])${SPACE}?h${SPACE}?([0-5]\d)(?:${SPACE}?min)?${END}`, 'gu');
/** "alle 14.30" and "a las 14.30", but not the number "14.30". */
const TIME_WITH_DOT = /(?<=(?<!\p{L})(?:a las|las|ore|alle|dalle)\s)([01]?\d|2[0-3])\.([0-5]\d)(?!\d|[.,]\d)/giu;
/** "14:30 h" */
const TIME_WITH_UNIT = new RegExp(String.raw`${START}((?:[01]?\d|2[0-4]):[0-5]\d)${SPACE}?h${END}`, 'gu');
/** "-5 °C", "-0,8 %" and "−5", but not "3-5" and "5 − 3". */
const MINUS = /(?<![^\s(])(?:-(?=\d+(?:,\d+)?\s?[°%])|−(?=\d))/gu;
/** "XIVe siècle", "au XXe", "2e", "2ème"; a single Roman letter only before a word that fits, as Xe is xenon too. */
const ORDINAL = /(?<![\p{L}\p{N}]|\d[.,])(?:(\d{1,2})(?:e|ème|ᵉ)(?![\p{L}\p{N}]|[-+−]\d+(?!\d|e|ème|ᵉ))|([XVI]{2,})(?:e|ème|ᵉ)(?![\p{L}\p{N}])|([XV])(?:e|ème|ᵉ)(?=\s+(?:siècle|République|arrondissement|dynastie|(?:et|ou|au)\s+[XVI]+e)))/gu;
const ORDINAL_STEMS = (',,deux,trois,quatr,cinqu,six,sept,huit,neuv,dix,onz,douz,treiz,quatorz,quinz,seiz,' +
    'dix-sept,dix-huit,dix-neuv').split(',');
const ROMAN_DIGITS = { I: 1, V: 5, X: 10 };

/** "XIV" as 14, or 0 for letters that are no number below 40. */
function romanNumber(letters) {
    if (!/^X{0,3}(?:IX|IV|V?I{0,3})$/.test(letters)) return 0;
    const digits = Array.from(letters, letter => ROMAN_DIGITS[letter]);
    return digits.reduce((sum, digit, i) => sum + (digit < (digits[i + 1] || 0) ? -digit : digit), 0);
}

/** 14 as "quatorzième": the voices read the letter in "14e". */
function frenchOrdinal(number) {
    if (number < 20) return `${ORDINAL_STEMS[number]}ième`;
    if (number >= 40) return `${number}ième`;
    const [tens, stem] = number < 30 ? ['vingt', 'vingt'] : ['trente', 'trent'];
    const rest = number % 10;
    if (rest === 0) return `${stem}ième`;
    return rest === 1 ? `${tens}-et-unième` : `${tens}-${ORDINAL_STEMS[rest]}ième`;
}

/** "un euro", "2 euros", "duas libras" */
function count(language, number, [one, more]) {
    if (number === '1') return one;
    return `${number === '2' && language.two && one.startsWith('uma ') ? language.two : number} ${more}`;
}

/** "1.234,50", "1,234.50" and "1 234,50" as ["1234", "50"] */
function splitAmount(amount) {
    const [, whole, cents = ''] = amount.match(/^(.*?)(?:[.,](\d{1,2}))?$/);
    return [whole.replace(/\D/g, ''), cents];
}

function sayAmount({ language, currencies }, amount, scale, sign) {
    const [one, more, cent, cents] = currencies[sign];
    const [whole, decimals] = splitAmount(amount);
    const isThousand = scale && scale.toLowerCase() === language.thousand;
    if (scale || decimals.length === 1 || (decimals && !cent)) {
        const number = decimals ? `${whole} ${language.decimal} ${decimals}` : whole;
        if (!scale || isThousand) return `${number}${scale ? ' ' + scale : ''} ${more}`;
        return `${number} ${language.short?.[scale] || scale} ${language.of(more)}`;
    }
    const small = Number(decimals) ? count(language, String(Number(decimals)), [cent, cents]) : '';
    if (small && !Number(whole)) return small;
    return count(language, whole, [one, more]) + (small ? ` ${language.and} ${small}` : '');
}

/** { km: ['un kilómetro', 'kilómetros'], ... } */
function createTable(names, ...lists) {
    const columns = lists.map(list => list.split(', '));
    return Object.fromEntries(columns[0].map((_word, i) => [names[i], columns.map(column => column[i])]));
}

function createRules(language) {
    const months = language.months.split(' ');
    const currencies = createTable(CURRENCIES, language.currency, language.currencies, language.cent, language.cents);
    const signs = Object.keys(currencies).join('|').replaceAll('$', String.raw`\$`);
    const scale = String.raw`(?:${SPACE}(${language.millions}|${language.thousand}))?`;
    // "R$ 200 mil reais": the word is not said twice.
    const names = language.currencies.split(', ').join('|');
    const repeated = String.raw`(?:${SPACE}(?:d[ei]${SPACE}|d['’])?(?:${names})(?!\p{L}))?`;
    const units = createTable(UNITS, language.one, language.more);
    for (const unit of ['km', 'm', 'cm', 'mm']) {
        for (const [power, words] of [['²', language.square], ['³', language.cubic]]) {
            units[unit + power] = units[unit].map((name, i) => `${name} ${words[i]}`);
        }
    }
    for (const [unit, per] of [['km', 'h'], ['m', 's']]) {
        units[`${unit}/${per}`] = units[unit].map(name => `${name} ${language.per[per]}`);
    }
    const unitNames = Object.keys(units).sort((a, b) => b.length - a.length).join('|');
    return {
        language, months, units, currencies,
        // A sign after a number and a space belongs to that number: "12 € 50". Only French writes "12 $".
        signFirst: new RegExp(String.raw`(?<![\p{L}\p{N}$€£¥]|\d${SPACE}(?=${language === LANGUAGES.f ? '[$€£¥]' : '[€£¥]'}))(?:USD?|U)?(${signs})${SPACE}?(${AMOUNT.replace(String.raw`\1`, String.raw`\3`)})${scale}${END}${repeated}(?!${SPACE}?[$€£¥]|${SPACE}?(?:[kKM]|MM|bn|mn|mdd)(?!\p{L}))`, 'gu'),
        signLast: new RegExp(String.raw`(?<![\p{L}\p{N}$€£¥]|\d[.,:]|(?<!\d${SPACE}?)[$€£¥]${SPACE})(${AMOUNT.replace(String.raw`\1`, String.raw`\2`)})${scale}${SPACE}?(${signs})(?![\p{L}\p{N}])`, 'gu'),
        // Not the article in "1789 l'Assemblée", and not the million in "£38m".
        unit: new RegExp(String.raw`${START}(?<![$€£¥])(\d+(?:,\d+)?)${SPACE}?(${unitNames})(?![\p{L}\p{N}/²³^]|${SPACE}?['’ʼ])`, 'gu'),
    };
}

const RULES = Object.freeze(Object.fromEntries(
    Object.entries(LANGUAGES).map(([letter, language]) => [letter, createRules(language)])));

/**
 * @param {string} text
 * @param {string} [voice] the ID of a Kokoro voice: its first letter is the language.
 *     For a server mix, the first voice decides.
 * @returns {string} the text, without changes for a voice of any other language
 */
export function sayNumbersInLanguageOf(text, voice) {
    const rules = RULES[(voice || '').trim()[0]?.toLowerCase()];
    if (!rules || !/[\dXVI]/.test(text)) return text;
    const { language, months, units, signFirst, signLast, unit } = rules;

    if (language === LANGUAGES.f) {
        text = text.replace(ORDINAL, (match, digits, ...roman) => {
            const number = digits ? Number(digits) : romanNumber(roman[0] || roman[1]);
            return number > 1 ? frenchOrdinal(number) : match;
        });
    }
    return text
        .replace(DATE, (_match, day, _separator, month, year) =>
            language.date(String(Number(day)), months[month - 1], year))
        .replace(TIME, (_match, hours, minutes) =>
            minutes === '00' ? count(language, String(Number(hours)), units.h)
                : language.time(count(language, String(Number(hours)), units.h), minutes))
        .replace(TIME_WITH_DOT, (_match, hours, minutes) => (minutes === '00' ? hours : `${hours}:${minutes}`))
        .replace(TIME_WITH_UNIT, (_match, time) => `${time.replace(':00', '')} ${units.h[1]}`)
        .replace(signFirst, (_match, sign, amount, _separator, scale) => sayAmount(rules, amount, scale, sign))
        .replace(signLast, (_match, amount, _separator, scale, sign) => sayAmount(rules, amount, scale, sign))
        .replace(THOUSANDS, number => (IP_ADDRESS.test(number) ? number : number.replace(/\D/g, '')))
        .replace(MINUS, `${language.minus} `)
        .replace(unit, (_match, number, name) => count(language, number, units[name]))
        .replace(DECIMALS, (match, whole, decimals) =>
            whole !== '0' && whole.length <= 3 && decimals.length === 3 ? match
                : `${whole} ${language.decimal} ${decimals}`);
}
