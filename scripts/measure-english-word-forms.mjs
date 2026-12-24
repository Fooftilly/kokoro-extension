// How well do the rules of english-word-forms.js agree with CMUdict? Every entry that a
// rule can build is hidden in turn, built by the rule, and compared with the entry.
//
//   node scripts/measure-english-word-forms.mjs cmudict.dict [words.txt]
//
// cmudict.dict: the file pinned in model-catalog.js. words.txt (optional): one word per
// line, the commonest first, with or without a count after it. It limits the second
// result to words that people use, and shows how many words the rules add.
import { readFile } from 'node:fs/promises';

const [dictionaryPath, wordsPath] = process.argv.slice(2);
if (!dictionaryPath) {
    console.error('Usage: node scripts/measure-english-word-forms.mjs cmudict.dict [words.txt]');
    process.exit(2);
}
const source = await readFile(new URL('../english-word-forms.js', import.meta.url));
const { formOf, pronounceWordForm } =
    await import('data:text/javascript;base64,' + source.toString('base64'));

const dictionary = new Map();
const variants = new Map();
for (const line of (await readFile(dictionaryPath, 'utf8')).split(/\r?\n/)) {
    const [entry, phones] = line.split('#', 1)[0].trim().split(/\s+(.*)/);
    if (!phones || !/^[a-z']+(?:-[a-z']+)*(?:\(\d\))?$/.test(entry)) continue;
    const word = entry.replace(/\(\d\)$/, '');
    if (!dictionary.has(word)) dictionary.set(word, phones);
    variants.set(word, [...(variants.get(word) || []), phones]);
}
const words = wordsPath && new Set((await readFile(wordsPath, 'utf8')).split(/\r?\n/)
    .map((line) => line.split(/\s/)[0]).filter((word) => /^[a-z]+(?:['-][a-z]+)*$/.test(word)));

// CMUdict itself varies the stress marks and the unstressed vowels of related words.
const sounds = (phones) => phones.replaceAll(/\b(?:IH0|AH[012])\b/g, 'X').replaceAll(/\d/g, '');

const results = {};
for (const [word, phones] of [...dictionary]) {
    dictionary.delete(word);
    const form = formOf(word, dictionary);
    if (form) {
        const agrees = variants.get(word)
            .some((variant) => sounds(variant) === sounds(form.phones));
        const result = results[form.rule] ??= { entries: 0, agree: 0, common: 0, commonAgree: 0 };
        result.entries++;
        result.agree += agrees;
        if (words?.has(word)) {
            result.common++;
            result.commonAgree += agrees;
        }
    }
    dictionary.set(word, phones);
}
const percent = (part, whole) => (whole ? (part / whole * 100).toFixed(1) + ' %' : '-');
console.table(Object.fromEntries(Object.entries(results).map(([rule, result]) => [rule, {
    entries: result.entries,
    agree: percent(result.agree, result.entries),
    ...(words && { common: result.common, 'common agree': percent(result.commonAgree, result.common) }),
}])));

if (words) {
    const known = (word) => dictionary.has(word) || Boolean(pronounceWordForm(word, dictionary));
    const missing = [...words].filter((word) => !dictionary.has(word));
    const forms = missing.filter((word) => !word.includes('-') && known(word));
    const compounds = missing.filter((word) => word.includes('-') && word.split('-').every(known));
    console.log(`${words.size} words, ${missing.length} not in the dictionary. ` +
        `Now read: ${forms.length} forms and ${compounds.length} words with hyphens.`);
}
