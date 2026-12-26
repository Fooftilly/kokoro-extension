import { processContent } from '../text-processor.js';

// Mock findRange since we don't really want to test DOM range finding here
jest.mock('../dom-utils.js', () => ({
    findRange: jest.fn(() => null)
}));

describe('processContent Regressions', () => {
    let segmenter;

    beforeAll(() => {
        // Mock global dependencies
        window.DOMPurify = {
            sanitize: (html) => html
        };

        // Mock minimal compromise (nlp)
        window.nlp = (text) => ({
            contractions: () => ({
                expand: () => { }
            }),
            text: () => text,
            topics: () => ({
                out: () => []
            })
        });

        // Mock transliterate
        window.transliterate = (text) => text;

        // Use real Intl.Segmenter if available (Node 16+)
        if (typeof Intl.Segmenter !== 'undefined') {
            segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
        } else {
            // Fallback mock check for sentence splitting
            segmenter = {
                segment: (text) => {
                    const segments = [];
                    // Simplistic split looking for ". "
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

    test('preserves source-page wording separately from normalized spoken words', () => {
        const source = 'The parcel weighed 5 kg on Nov 8.';
        const result = processContent([{ type: 'text', content: source }], segmenter);
        expect(result.sentences).toHaveLength(1);
        const sentence = result.sentences[0];
        expect(sentence.sourceText).toBe(source);
        expect(sentence.sourceBlockText).toBe(source);
        expect(sentence.blockIndex).toBe(0);
        expect(sentence.text).not.toBe(source);
    });

    test('provides the entire original paragraph as disambiguation context', () => {
        const source = 'The sample weighed 5 kg. This was recorded on Nov 8.';
        const result = processContent([{ type: 'text', content: source }], segmenter);
        for (const sentence of result.sentences) {
            expect(sentence.sourceBlockText).toBe(source);
            expect(source).toContain(sentence.sourceText);
        }
    });

    test('Regression: Chemical formulas (CO2)', () => {
        const output = runProcessor('Levels of CO2 are rising.');
        expect(output).toMatch(/carbon dioxide/i);
    });

    test('Regression: Fractions (1/2)', () => {
        const output = runProcessor('Add 1/2 cup of sugar.');
        expect(output).toMatch(/1 half/i);
    });

    test('Regression: Dates (Feb. 2011)', () => {
        const output = runProcessor('Back in Feb. 2011.');
        expect(output).toMatch(/February 2011/i);
    });

    test('Regression: Units (μm)', () => {
        const output = runProcessor('The size is 5 μm.');
        expect(output).toMatch(/5 micrometers/i);
    });

    test('Regression: Units with Micro Sign (U+00B5)', () => {
        const output = runProcessor('The size is 10\u00B5m.');
        expect(output).toMatch(/10 micrometers/i);
    });

    test('Regression: Temperature (degrees C)', () => {
        const output = runProcessor('It is 25°C outside.');
        expect(output).toMatch(/25 degrees Celsius/i);
    });

    test('Regression: Roman Numerals (Henry VIII)', () => {
        const output = runProcessor('Henry VIII was a king.');
        expect(output).toMatch(/Henry the eighth/i);
    });

    test('Feature: Em-Dash Pause', () => {
        const output = runProcessor('Wait—there is more.');
        expect(output).toMatch(/Wait, there is more/);
    });

    test('Regression: Abbreviation no. (Number)', () => {
        const output = runProcessor('issue no. 253');
        expect(output).toMatch(/issue Number 253/i);
    });

    test('Regression: Abbreviation pp. (pages)', () => {
        const output = runProcessor('See pp. 45–77.');
        expect(output).toMatch(/See pages 45 to 77/i);
    });

    test('Regression: Abbreviation p. (page)', () => {
        const output = runProcessor('See p. 45.');
        expect(output).toMatch(/See page 45/i);
    });

    test('Feature: Blockquote Property Propagation', () => {
        const blocks = [{ type: 'text', content: 'Quoted text', isQuote: true }];
        const result = processContent(blocks, segmenter);
        expect(result.renderData[0].isQuote).toBe(true);
    });

    test('the player gets the number of a list item (#404)', () => {
        const item = { type: 'list-item', content: 'Some text', depth: 0, listType: 'ol' };
        const { renderData } = processContent([{ ...item, number: 3 }, { ...item, isContinued: true }, item], segmenter);
        expect(renderData.map(b => [b.number, b.isContinued])).toEqual([[3, undefined], [undefined, true], [undefined, undefined]]);
    });

    test('Feature: Decade Pronunciation (1940s)', () => {
        const output = runProcessor('In the 1940s there was...');
        expect(output).toMatch(/19 forties/i);
    });

    test('Feature: Decade Pronunciation (2000s)', () => {
        const output = runProcessor('Since the 2000s');
        expect(output).toMatch(/two thousands/i);
    });

    test('Feature: Sentence Merging - Abbreviations', () => {
        const blocks = [{ type: 'text', content: 'Dr. Smith is here.' }];
        const result = processContent(blocks, segmenter);
        expect(result.sentences.length).toBe(1);
        expect(result.sentences[0].text).toBe('Dr. Smith is here.');
    });

    test('Feature: Sentence Merging - Initials', () => {
        const blocks = [{ type: 'text', content: 'J. R. R. Tolkien.' }];
        const result = processContent(blocks, segmenter);
        expect(result.sentences.length).toBe(1);
    });

    test('Regression: No split on possessive (Dedekind’s)', () => {
        const blocks = [{ type: 'text', content: 'This is unrelated to Dedekind’s work.' }];
        const result = processContent(blocks, segmenter);
        expect(result.sentences.length).toBe(1);
        expect(result.sentences[0].text).toContain("Dedekind’s work");
    });

    test('Snapshot: Complex Scientific Text', () => {
        const text = `
            Fig. 1 shows that CO2 levels increased by 50% (approx. 200 ppm).
            The temp. reached 25°C.
            Henry VIII died in Jan. 1547.
            See e.g. Smith et al. (2020) for more details.
        `.trim().replace(/\s+/g, ' ');

        const output = runProcessor(text);
        expect(output).toMatchSnapshot();
    });

    test('Feature: Roman Numerals with Suffix', () => {
        const output = runProcessor('Plate XXVIIIa shows the details.');
        expect(output).toMatch(/twenty-eight a/i);
    });

    test('Feature: Date Ranges Expansion', () => {
        const output = runProcessor('The period 1990–91 was critical.');
        expect(output).toMatch(/1990 to 1991/i);
    });

    test('Feature: Date Pronunciation (22 June 1915)', () => {
        expect(runProcessor('Born on 22 June 1915.')).toMatch(/the twenty second of June, 1915/i);
        expect(runProcessor('On 1 Jan 2000.')).toMatch(/the first of January, 2 thousand/i);
        expect(runProcessor('The 3rd of May.')).not.toMatch(/the 3rdrd of May/);
        expect(runProcessor('Since Dec. 16, it happened.')).toMatch(/Since December sixteenth, it happened/i);
    });

    test('Feature: Sentence Splitting (Month Abbreviations)', () => {
        const result = runProcessor('Since Dec. 16, Shasta has risen.');
        expect(result).toMatch(/December sixteenth/);
    });

    test('Feature: ISO 8601 Dates (2023-12-25)', () => {
        expect(runProcessor('Date: 2023-12-25')).toMatch(/the twenty fifth of December, 2023/i);
    });

    test('Feature: Month Day Year Dates (Dec 25 2023)', () => {
        expect(runProcessor('On Dec 25, 2023')).toMatch(/the twenty fifth of December, 2023/i);
        expect(runProcessor('On December 25 2023')).toMatch(/the twenty fifth of December, 2023/i);
        expect(runProcessor('On Jan. 1, 2000')).toMatch(/the first of January, 2 thousand/i);
    });

    test('Feature: Month Day Dates (February 5)', () => {
        expect(runProcessor('on February 5 and 25')).toMatch(/February fifth and twenty fifth/i);
    });

    test('Feature: Scientific Units (mW/m2 vs MW/m2)', () => {
        const output1 = runProcessor('Intensity is 5 mW/m2.');
        expect(output1).toMatch(/5 milliwatts per square meter/i);
        const output2 = runProcessor('Power is 5 MW/m2.');
        expect(output2).toMatch(/5 megawatts per square meter/i);
    });

    test('Feature: Case-sensitive unit expansion (MW vs mW, MJ vs mJ)', () => {
        expect(runProcessor('10 MW')).toMatch(/10 megawatts/i);
        expect(runProcessor('10 mW')).toMatch(/10 milliwatts/i);
        expect(runProcessor('10 MJ')).toMatch(/10 megajoules/i);
        expect(runProcessor('10 mJ')).toMatch(/10 millijoules/i);
        expect(runProcessor('10 mj')).toMatch(/10 millijoules/i);
    });

    test('Feature: Negative Numbers', () => {
        const output = runProcessor('The temperature drops to -5 degrees Celsius.');
        expect(output).toMatch(/minus 5 degrees Celsius/i);
    });

    test('Feature: Cubic Meters', () => {
        const output = runProcessor('Volume is 10 m3.');
        expect(output).toMatch(/10 cubic meters/i);
    });

    test('Feature: Velocity', () => {
        const output = runProcessor('Speed is 30 m/s.');
        expect(output).toMatch(/30 meters per second/i);
    });

    test('Feature: Dimensions (20 cm × 8 cm)', () => {
        const output = runProcessor('size being 20 cm × 8 cm (8 in × 3 in)');
        expect(output).toMatch(/20 centimeters by 8 centimeters/i);
        expect(output).toMatch(/8 inches by 3 inches/i);
    });

    test('Feature: Dimensions with "x" (20x20)', () => {
        const output = runProcessor('Resolution 1920x1080 and 4 x 4.');
        expect(output).toMatch(/1920 by 1080/);
        expect(output).toMatch(/4 by 4/);
    });

    test('Feature: Dimensions hex safeguard', () => {
        const output = runProcessor('Address 0x10 is invalid.');
        expect(output).toMatch(/0x10/);
        expect(output).not.toMatch(/0 by 10/);
    });

    test('Feature: Ratios (1:2)', () => {
        expect(runProcessor('The ratio is 1:2.')).toMatch(/1 to 2/);
    });

    test('Feature: Day Names (Mon. - Sat.)', () => {
        expect(runProcessor('See you on Mon.')).toMatch(/Monday/);
        expect(runProcessor('Meeting on Thurs.')).toMatch(/Thursday/);
        expect(runProcessor('Open Sat.')).toMatch(/Saturday/);
    });

    test('Feature: Acronyms with s/\'s (LLMs, MIT’s)', () => {
        expect(runProcessor('LMs and LLMs.')).toMatch(/L Ms and L L Ms/);
        expect(runProcessor('MIT’s researchers.')).toMatch(/M I T 's researchers/);
    });

    describe('Feature: Units (Parameterized)', () => {
        const unitCases = [
            { input: '10 cm', expected: /10 centimeters/ },
            { input: '5 kg', expected: /5 kilograms/ },
            { input: '100 Hz', expected: /100 Hz/ },
            { input: '50 km', expected: /50 kilometers/ },
            { input: '30 mm', expected: /30 millimeters/ },
            { input: '10 m', expected: /10 meters/ },
            { input: '500 mg', expected: /500 mg/ },
            { input: '10 μm', expected: /10 micrometers/ },
            { input: '10 kW', expected: /10 kilowatts/ },
            { input: '10 W', expected: /10 watts/ }
        ];

        unitCases.forEach(({ input, expected }) => {
            test(`Unit: ${input}`, () => {
                expect(runProcessor(input)).toMatch(expected);
            });
        });
    });

    describe('Feature: Dates (Parameterized)', () => {
        const dateCases = [
            // Updated expectations based on current normalization behavior
            { input: 'Jan 1, 2020', expected: /the first of January, 2020/ },
            { input: 'Feb. 14', expected: /February fourteenth/ },
            { input: 'March 15th', expected: /March fifteenth/ },
            { input: '2023-12-25', expected: /twenty fifth of December, 2023/ },
            { input: '01/01/2000', expected: /first of January, 2 thousand/ }
        ];

        dateCases.forEach(({ input, expected }) => {
            test(`Date: ${input}`, () => {
                expect(runProcessor(input)).toMatch(expected);
            });
        });
    });

    test('Feature: Year Pronunciation (1805)', () => {
        expect(runProcessor('In 1805 he died.')).toMatch(/18 o 5/);
        expect(runProcessor('Back in 1909.')).toMatch(/19 o 9/);
        // Ensure regular years or 2000s are not affected negatively
        expect(runProcessor('In 1999')).toMatch(/1999/); // Should probably stay 1999 or be handled by TTS
        expect(runProcessor('In 2005')).not.toMatch(/20 o 5/); // "two thousand five" typically
    });

    describe('Feature: Abbreviations (Parameterized)', () => {
        const abbrevCases = [
            { input: 'viz.', expected: /namely/ },
            { input: 'i.e.', expected: /that is/ },
            { input: 'e.g.', expected: /for example/ },
            { input: 'no. 5', expected: /Number 5/ },
            { input: 'pp. 10-12', expected: /pages 10 to 12/ },
            { input: 'The Public v. the Late', expected: /The Public versus the Late/ },
            { input: 'Smith v. Jones', expected: /Smith versus Jones/ },
            { input: 'John V. Smith', expected: /John V. Smith/ },
            { input: 'William Jr, born in', expected: /William Junior, born/ }
        ];

        abbrevCases.forEach(({ input, expected }) => {
            test(`Abbrev: ${input}`, () => {
                expect(runProcessor(input)).toMatch(expected);
            });
        });
    });

    test('Feature: Math Rules (3xy, x2)', () => {
        expect(runProcessor('Given 3xy.')).toMatch(/3 x y/);
        expect(runProcessor('Solve for x2.')).toMatch(/x squared/);
        expect(runProcessor('y3 is positive.')).toMatch(/y cubed/);
    });

    describe('Feature: Regnal vs Non-regnal Roman Numerals (Parameterized)', () => {
        const regnalCases = [
            { input: 'Henry IV was king.', expected: /Henry the fourth/ },
            { input: 'Elizabeth II.', expected: /Elizabeth the second/ },
            { input: 'Charles I:', expected: /Charles the first/ },
            { input: 'King Charles I was...', expected: /Charles the first/ },
            { input: 'Elizabeth I, queen of...', expected: /Elizabeth the first/ },
            { input: 'Richard III’s death', expected: /Richard the third’s/ },
            { input: 'Henry IV, V and VI', expected: /Henry the fourth, the fifth and the sixth/ },
            { input: 'Louis XIV', expected: /Louis the fourteenth/ },
            { input: 'Pope John XXIII', expected: /Pope John the twenty.?third/ }
        ];

        regnalCases.forEach(({ input, expected }) => {
            test(`Regnal: ${input}`, () => {
                expect(runProcessor(input)).toMatch(expected);
            });
        });

        const nonRegnalCases = [
            { input: 'Chapter IV is long.', expected: /Chapter four/ },
            { input: 'Part V of the poem', expected: /Part five/ },
            { input: 'Vol. III.', expected: /Volume three/ },
            { input: 'World War II.', expected: /World War two/ },
            { input: 'Model X', expected: /Model ten/ },
            { input: 'Grade XII', expected: /Grade twelve/ },
            { input: 'Case I', expected: /Case one/ },
            { input: 'I — THE HISTORICAL BACKGROUND', expected: /one\s*(?:—|,)\s*THE HISTORICAL BACKGROUND/ },
            { input: 'II - SOME OTHER TOPIC', expected: /two - SOME OTHER TOPIC/ },
            { input: 'I – Orwell', expected: /one – Orwell/ }
        ];

        nonRegnalCases.forEach(({ input, expected }) => {
            test(`Non-Regnal: ${input}`, () => {
                expect(runProcessor(input)).toMatch(expected);
            });
        });
    });

    test('Feature: Roman Numeral I Safety (Pronoun)', () => {
        expect(runProcessor('The Charles I knew was good.')).toMatch(/Charles I knew/);
        expect(runProcessor('However, I went home.')).toMatch(/However, I went/);
        expect(runProcessor('May I go?')).toMatch(/May I go/);
        expect(runProcessor('Philip I thought it was...')).toMatch(/Philip I thought/);
        expect(runProcessor('Charles I am your father')).toMatch(/Charles I am/);
    });

    test('Feature: Ordinal Possessives (20th’s)', () => {
        expect(runProcessor('the 20th’s major debates')).toMatch(/twentieth’s/);
    });

    test('Edge Case: Empty or whitespace input', () => {
        const blocks = [{ type: 'text', content: '   ' }];
        const result = processContent(blocks, segmenter);
        expect(result.sentences.length).toBe(0);
    });

    test('Edge Case: Multiple spaces and newlines', () => {
        const input = 'Sentence one. \n \n Sentence two.';
        const output = runProcessor(input);
        expect(output).toMatch(/Sentence one\. Sentence two\./);
    });


    test('Feature: Ordinal Normalization (Large Numbers)', () => {
        expect(runProcessor('In this 250th anniversary')).toMatch(/two hundred and fiftieth/i);
        expect(runProcessor('100th')).toMatch(/one hundredth/i);
        expect(runProcessor('1000th')).toMatch(/one thousandth/i);
        expect(runProcessor('1250th')).toMatch(/one thousand two hundred and fiftieth/i);

        expect(runProcessor('101st')).toMatch(/one hundred and first/i);
        expect(runProcessor('102nd')).toMatch(/one hundred and second/i);
        expect(runProcessor('103rd')).toMatch(/one hundred and third/i);
        expect(runProcessor('111th')).toMatch(/one hundred and eleventh/i);
        expect(runProcessor('121st')).toMatch(/one hundred and twenty first/i);
        expect(runProcessor('522nd')).toMatch(/five hundred and twenty second/i);
        expect(runProcessor('953rd')).toMatch(/nine hundred and fifty third/i);
    });

    describe('Date Normalization Discovery', () => {
        const formats = [
            { name: 'Month Day (Full)', input: 'February 5', expected: /February fifth/i },
            { name: 'Month Day (Abbrev)', input: 'Feb 5', expected: /February fifth/i },
            { name: 'Month Day (Abbrev dot)', input: 'Feb. 5', expected: /February fifth/i },
            { name: 'Day Month (Full)', input: '5 February', expected: /the fifth of February/i },
            { name: 'Day Month (Abbrev)', input: '5 Feb', expected: /the fifth of February/i },
            { name: 'Month Year', input: 'February 2024', expected: /February 2024/i },
            { name: 'Numeric Date (US)', input: '02/05/2024', expected: /the fifth of February, 2024/i },
            { name: 'Numeric Date (Euro)', input: '05.02.2024', expected: /the fifth of February, 2024/i },
            { name: 'Numeric Month Day', input: '02/05', expected: /February fifth/i },
            { name: 'Day of Week and Date', input: 'Friday, February 5', expected: /Friday, February fifth/i },
            { name: 'Multiple Dates', input: 'February 5, 10, and 15', expected: /February fifth, tenth, and fifteenth/i },
            { name: 'Date with Suffix', input: 'February 5th', expected: /February fifth/i },
            { name: 'The ordinal of Month', input: 'the 5th of February', expected: /the fifth of February/i },
            { name: 'Year Range (expanded)', input: '2020-2022', expected: /2020 to 2022/i },
            { name: 'Partial Year Range', input: '2020-22', expected: /2020 to 2022/i }
        ];

        formats.forEach(f => {
            test(`Discovery: ${f.name} (${f.input})`, () => {
                const output = runProcessor(f.input);
                expect(output).toMatch(f.expected);
            });
        });
        describe('Comprehensive Roman Numeral Tests', () => {
            test('Regent names with I and V', () => {
                expect(runProcessor('Charles I was a king.')).toMatch(/Charles the first/);
                expect(runProcessor('Louis V reigned long.')).toMatch(/Louis the fifth/);
                expect(runProcessor('Edward I arrived.')).toMatch(/Edward the first/);
                expect(runProcessor('Philip V ruled.')).toMatch(/Philip the fifth/);
            });

            test('Possessives for regents', () => {
                expect(runProcessor('Charles I\'s reign.')).toMatch(/Charles the first's/);
                expect(runProcessor('Louis V’s decree.')).toMatch(/Louis the fifth’s/);
            });

            test('Lists of regents', () => {
                expect(runProcessor('Kings Charles I and II.')).toMatch(/Charles the first and the second/);
                expect(runProcessor('Louis IV & V.')).toMatch(/Louis the fourth and the fifth/);
                expect(runProcessor('Henry IV, V and VI.')).toMatch(/fourth, the fifth and the sixth/);
            });

            test('Titles preceding names', () => {
                expect(runProcessor('King Charles I.')).toMatch(/King Charles the first/);
                expect(runProcessor('Queen Elizabeth I.')).toMatch(/Queen Elizabeth the first/);
                expect(runProcessor('Pope John V.')).toMatch(/Pope John the fifth/);
            });

            test('Non-regnal triggers', () => {
                expect(runProcessor('Chapter I.')).toMatch(/Chapter one/);
                expect(runProcessor('Part V.')).toMatch(/Part five/);
                expect(runProcessor('Section I.')).toMatch(/Section one/);
                expect(runProcessor('Vol. V.')).toMatch(/Volume five/);
                expect(runProcessor('War I.')).toMatch(/War one/);
            });

            test('I Safety: Pronoun cases (Should NOT normalize)', () => {
                expect(runProcessor('As I was saying.')).toMatch(/As I was/);
                expect(runProcessor('If I can.')).toMatch(/If I can/);
                expect(runProcessor('Maybe I will.')).toMatch(/Maybe I will/);
                expect(runProcessor('Charles I know.')).toMatch(/Charles I know/);
                expect(runProcessor('Louis I think.')).toMatch(/Louis I think/);
                expect(runProcessor('King I am.')).toMatch(/King I am/);
            });

            test.each([
                'Yesterday I walked home.', 'After I finished lunch, we left.', 'Now I understand the problem.',
                'Can I ask a question?', 'Did I miss it?', 'Should I stay?', 'On Monday I called him.',
                'In July I moved to Paris.', 'Later I would go home.', 'Malcolm X spoke in Harlem.',
                'People of Generation X remember it.', 'No I do not think so.', 'No. I do not agree.',
                'Yesterday I of course went.', 'The Prince of Wales I met.', 'He met the King. Yesterday I left.',
                'The Lord Jesus Christ I know.',
            ])('a single letter after any other word stays: %s (#346)', (text) => {
                expect(runProcessor(text)).toBe(text);
            });

            test.each([
                ['Queen Margaret I ruled.', 'Queen Margaret the first ruled.'],
                ['Pope John X died.', 'Pope John the tenth died.'],
                ['Emperor Franz Joseph I ruled.', 'Emperor Franz Joseph the first ruled.'],
                ['Peter I of Russia', 'Peter the first of Russia'],
                ['Haakon V of Norway', 'Haakon the fifth of Norway'],
                ['Zog I of the Albanians', 'Zog the first of the Albanians'],
                ['Henry IV, V and VI', 'Henry the fourth, the fifth and the sixth'],
                ['Act V, Scene I', 'Act five, Scene one'],
                ['World War I ended.', 'World War one ended.'],
                ['See chapter No. I.', 'See chapter No. one.'],
            ])('a title or a word such as "Act" makes it a number: %s (#346)', (text, expected) => {
                expect(runProcessor(text)).toBe(expected);
            });

            test('I Safety: True regents (Should normalize)', () => {
                expect(runProcessor('Charles I lived.')).toMatch(/Charles the first lived/);
                expect(runProcessor('Edward I fought.')).toMatch(/Edward the first fought/);
                // Standalone with non-pronoun characters following
                expect(runProcessor('Charles I, however, lived.')).toMatch(/Charles the first/);
            });

            test('Middle Initials (Should NOT normalize)', () => {
                expect(runProcessor('John V. Smith')).toMatch(/John V. Smith/);
                expect(runProcessor('Edward I. Smith')).toMatch(/Edward I. Smith/);
                expect(runProcessor('Charles V. Smith arrived.')).toMatch(/Charles V. Smith/);
            });

            test('Headings or start of sentence', () => {
                expect(runProcessor('I. Intro')).toMatch(/one. Intro/);
                expect(runProcessor('V. Appendix')).toMatch(/five. Appendix/);
                expect(runProcessor('X: End')).toMatch(/ten: End/);
                expect(runProcessor('I — THE BACKGROUND')).toMatch(/one\s*(?:—|,)\s*THE BACKGROUND/);
                expect(runProcessor('I – Orwell')).toMatch(/one – Orwell/);
            });
        });
    });
});
