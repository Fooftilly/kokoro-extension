import { processContent } from '../text-processor.js';

// Mock findRange since we don't really want to test DOM range finding here
jest.mock('../dom-utils.js', () => ({
    findRange: jest.fn(() => null)
}));

require('../pronunciation-dictionary.js');

describe('Pronunciation and Math Fixes', () => {
    let segmenter;

    beforeAll(() => {
        // Mock global dependencies
        window.DOMPurify = {
            sanitize: (html) => html
        };

        // Mock minimal compromise (nlp)
        window.nlp = (text) => {
            const doc = {
                contractions: () => ({
                    expand: () => { }
                }),
                text: () => text,
                topics: () => ({
                    out: (format) => {
                        if (format === 'array') {
                            // Extract words starting with capital letters as "topics" for testing
                            // Avoid using \b which fails on non-ASCII characters
                            const regex = /(?:^|[^a-zA-Z0-9\u00C0-\u017F])([A-Z][a-z\u00C0-\u017F]+(?:\s+[A-Z][a-z\u00C0-\u017F]+)*)(?=[^a-zA-Z0-9\u00C0-\u017F]|$)/g;
                            const matches = [];
                            let match;
                            while ((match = regex.exec(text)) !== null) {
                                matches.push(match[1]);
                            }
                            return matches;
                        }
                        return [];
                    }
                })
            };
            return doc;
        };

        // Mock custom pronunciations
        window.kokoroCustomPronunciations = {
            "Hegel": "[Hegel](/hay-gel/)",
            "Gramsci": "[Gramsci](/gram-shee/)",
            "Thomas Aquinas": "[Thomas Aquinas](/tom-as a-kwi-nas/)",
            "Vuk Karadžić": "[Vuk Karadžić](/vook ka-ra-djetch/)"
        };

        // Mock transliterate
        window.transliterate = (text) => text;

        if (typeof Intl.Segmenter !== 'undefined') {
            segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
        } else {
            segmenter = {
                segment: (text) => {
                    const segments = [];
                    let parts = text.split(/([.!?]\s+)/);
                    let index = 0;
                    for (let i = 0; i < parts.length; i += 2) {
                        let seg = parts[i];
                        if (parts[i + 1]) seg += parts[i + 1];
                        if (seg) {
                            segments.push({ segment: seg, index: index, input: text });
                            index += seg.length;
                        }
                    }
                    return segments;
                }
            };
        }
    });

    const runProcessor = (text) => {
        const blocks = [{ type: 'text', content: text }];
        const result = processContent(blocks, segmenter);
        return result.sentences.map(s => s.text).join(' ');
    };

    test('Acronyms with plural/possessive (LMs, LLMs, MIT’s)', () => {
        expect(runProcessor('language models (LMs)')).toContain('L Ms');
        expect(runProcessor('large language models (LLMs)')).toContain('L L Ms');
        expect(runProcessor('MIT’s')).toBe('M I T \'s');
    });

    test('Math equations (y = x)', () => {
        expect(runProcessor('y = x')).toBe('y equals x');
    });

    test('Math powers (x2 − 3xy = z2)', () => {
        // Unicode minus and equals sign
        const output = runProcessor('x2 − 3xy = z2');
        expect(output).toContain('x squared');
        expect(output).toContain('minus 3 x y');
        expect(output).toContain('equals z squared');
    });

    test('Fahrenheit (110° F)', () => {
        expect(runProcessor('110° F')).toBe('110 degrees Fahrenheit');
        expect(runProcessor('110 deg F')).toBe('110 degrees Fahrenheit');
    });

    test('Inches vs in disambiguation', () => {
        // Conflicting "in"
        expect(runProcessor('The box is 10 in. long.')).toContain('10 inches');
        expect(runProcessor('It is in the box.')).not.toContain('inches');
        expect(runProcessor('size is 5 in x 5 in')).toContain('5 inches by 5 inches');
    });

    test('Model names (o1, GPT-4o)', () => {
        expect(runProcessor('OpenAI’s GPT-4o')).toContain('4 o');
        expect(runProcessor('approach the precision of o1')).toContain('o 1');
    });

    test('Name pronunciation (Hegel, Gramsci, Vuk Karadžić)', () => {
        // We expect the text to be wrapped in [Name](/IPA/)
        expect(runProcessor('Hegel argued that...')).toContain('[Hegel](/hay-gel/)');
        expect(runProcessor('Gramsci and state theory')).toContain('[Gramsci](/gram-shee/)');
        expect(runProcessor('Thomas Aquinas wrote')).toContain('[Thomas Aquinas](/tom-as a-kwi-nas/)');
        expect(runProcessor('Vuk Karadžić is a linguist')).toContain('[Vuk Karadzhitsh](/vook ka-ra-djetch/)');
    });

    test('Dictionary rules apply without NLP topic detection (#200)', () => {
        window.kokoroCustomPronunciations = {
            version: 1,
            rules: [
                {
                    id: 'r1',
                    match: 'SQL',
                    replacement: 'sequel',
                    enabled: true,
                    caseSensitive: true,
                    wordBoundary: true,
                },
            ],
        };
        expect(runProcessor('Write SQL queries')).toContain('sequel');
        expect(runProcessor('Write sql queries')).toContain('sql');
    });

    test.each([
        ['GPT-4o', 'gee pee tee four oh', 'Ask GPT-4o now.', 'Ask gee pee tee four oh now.'],
        ['CO2', 'see oh two', 'Less CO2 is better.', 'Less see oh two is better.'],
        // The replacement itself is not normalized either.
        ['Foo', 'CO2', 'Measure Foo daily.', 'Measure CO2 daily.'],
    ])('rule for %s matches the original wording, as in the preview', (match, replacement, text, spoken) => {
        window.kokoroCustomPronunciations = { version: 1, rules: [{ match, replacement }] };
        expect(runProcessor(text)).toBe(spoken);
        expect(globalThis.KokoroPronunciationDictionary.buildTestSample(
            text, [{ match, replacement, enabled: true }])).toBe(spoken);
    });

    test('a rule makes text without letters speakable, as in the preview', () => {
        const rules = [
            { match: '東京', replacement: 'Tokyo', enabled: true },
            { match: '→', replacement: 'leads to', enabled: true },
        ];
        window.kokoroCustomPronunciations = { version: 1, rules };
        const process = (text) => processContent(
            [{ type: 'text', content: text, html: text }], segmenter).sentences;
        expect(process('東京').map((s) => s.text)).toEqual(['Tokyo']);
        expect(process('東京')[0].sourceText).toBe('東京');
        expect(process('→').map((s) => s.text)).toEqual(['leads to']);
        // Other scripts are read without a rule; symbols that no rule covers are skipped.
        expect(process('大阪').map((s) => s.text)).toEqual(['大阪']);
        expect(process('※')).toEqual([]);
    });

    test('Multilingual Phonetic Expansion', () => {
        // German
        expect(runProcessor('Übermäßig')).toMatch(/Uebermaessig/i); // Ue + ss
        // Spanish
        expect(runProcessor('España')).toMatch(/Espanya/i);
        // French (Using ch as common default for ç)
        expect(runProcessor('Garçon')).toMatch(/Garchon/i);
        // Turkish
        expect(runProcessor('Şeker, Ağaç')).toMatch(/Sheker, Ahach/i);
        // Nordic
        expect(runProcessor('Smørrebrød, Blåbær')).toMatch(/Smoerrebroed, Blaabaer/i);
    });
});
