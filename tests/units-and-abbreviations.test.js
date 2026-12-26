/**
 * @jest-environment jsdom
 */
// Uses the packaged libraries rather than mocks, as text-normalization-regressions.test.js does.
import nlp from 'compromise';
import createDOMPurify from 'dompurify';
import { parseEnglishLexicon, phonemizeEnglish } from '../english-g2p.js';
import { processContent } from '../text-processor.js';

describe('units, amounts and abbreviations', () => {
    const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
    const saved = {};

    beforeAll(() => {
        for (const key of ['nlp', 'DOMPurify']) saved[key] = window[key];
        window.nlp = nlp;
        window.DOMPurify = createDOMPurify(window);
    });

    afterAll(() => Object.assign(window, saved));

    const speak = (content) => processContent([{ type: 'text', content }], segmenter)
        .sentences.map(({ text }) => text).join(' ');
    const table = (name, rows) => test.each(rows)(`${name}: %s`, (input, expected = input) => {
        expect(speak(input)).toBe(expected);
    });

    table('a sign after the amount (#341)', [
        ['It cost 5m €.', 'It cost €5 million.'],
        ['It cost 3bn € or 2,5 Mio. € more.', 'It cost €3 billion or €2.5 million more.'],
        ['It cost 5 € or 2.50 €.', 'It cost €5 or €2.50.'],
        ['It cost 1.234,50 €, not 10 000 €.', 'It cost €1234.50, not €10000.'],
        ['It costs 5-10 €.', 'It costs €5 to 10.'],
        ['In 2020 500 € was a lot.', 'In 2020 €500 was a lot.'],
        ['It cost €5m, £3 and $1,234.50.', 'It cost €5 million, £3 and $1,234.50.'],
        ['It is a 5 m wide road.', 'It is a 5 meters wide road.'],
        ['It cost 5k €, 2 k € or 3 bn €.', 'It cost €5 thousand, €2 thousand or €3 billion.'],
    ]);

    table('a comparison without spaces', [
        ['We found p<0.05 and p < 0.1.', 'We found p less than 0.05 and p less than 0.1.'],
    ]);

    table('VS in capitals (#342)', [
        ['SPAIN VS ITALY tonight.', 'SPAIN versus ITALY tonight.'],
        ['TEAM 1 VS TEAM 2', 'TEAM 1 versus TEAM 2'],
        ['NEW VS CODE UPDATE'],
        ['I like VS Code, VSCode and Microsoft VS Code.'],
    ]);

    table('a letter with 2 or 3 (#353)', [
        ['Vitamin B2 and vitamin B3 are important.', 'Vitamin B 2 and vitamin B 3 are important.'],
        ['He passed the B2 exam and wants C2 next.', 'He passed the B 2 exam and wants C 2 next.'],
        ['She drives an Audi A3.', 'She drives an Audi A 3.'],
        ['Solve for x2.', 'Solve for x squared.'],
        ['Then y3 is positive.', 'Then y cubed is positive.'],
    ]);

    table('units with a prefix (#354)', [
        ['It moves at 7.9 km/s in orbit.', 'It moves at 7.9 kilometers per second in orbit.'],
        ['Growth was 5 cm/s or 3 mm/s.', 'Growth was 5 centimeters per second or 3 millimeters per second.'],
        ['The wind has 30 m/s.', 'The wind has 30 meters per second.'],
        ['It gets 1.5 kW/m² at noon.', 'It gets 1.5 kilowatts per square meter at noon.'],
        ['It gets 300 W/m² or 5 mW/m².', 'It gets 300 watts per square meter or 5 milliwatts per square meter.'],
        ['It makes 5 MW/m2.', 'It makes 5 megawatts per square meter.'],
        ['It moves 5 nm/s.'],
        ['It gets 6 TW/m².', 'It gets 6 TW per square meter.'],
    ]);

    table('a unit per hour, second or liter (#426)', [
        ['He drove at 100 km/h today.', 'He drove at 100 kilometers per hour today.'],
        ['He drove at 100-120 km/h.', 'He drove at 100 to 120 kilometers per hour.'],
        ['It was 100km/h, or 1,000 km/h.', 'It was 100 kilometers per hour, or 1,000 kilometers per hour.'],
        ['It runs 10 km/hr.', 'It runs 10 kilometers per hour.'],
        ['It runs 5 m/h or 5 m/min.', 'It runs 5 meters per hour or 5 meters per minute.'],
        ['Add 10 g/l or 2.5 g/L.', 'Add 10 grams per liter or 2.5 grams per liter.'],
        ['We had 12 mm/h of rain.', 'We had 12 millimeters per hour of rain.'],
        ['It falls at 9.8 m/s² here.', 'It falls at 9.8 meters per second squared here.'],
        ['It falls at 9.8 m/s2 or 9.8 m/s^2.', 'It falls at 9.8 meters per second squared or 9.8 meters per second squared.'],
        ['The value is in m/s² or m/s.', 'The value is in meters per second squared or meters per second.'],
        ['It crawls at 1 km/h or 2.1 km/h.', 'It crawls at 1 kilometer per hour or 2.1 kilometers per hour.'],
        ['It eats 5 kg/day.', 'It eats 5 kilograms/day.'],
        ['Open src/m/h/file.js and/or stop.'],
    ]);

    table('ordinals with a comma (#425)', [
        ['He is the 1,000th visitor.', 'He is the one thousandth visitor.'],
        ['The 2,500th one.', 'The two thousand five hundredth one.'],
        ['The 1,001st one.', 'The one thousand and first one.'],
        ['The 1,002nd one.', 'The one thousand and second one.'],
        ['The 100,000th one.', 'The one hundred thousandth one.'],
        ['The 1000th one.', 'The one thousandth one.'],
        ["The 1,000th's prize.", "The one thousandth's prize."],
        ['The 1,000,000th one and the 1000000th.'],
        ['The 0th one.', 'The 0 t h one.'],
        ['The 1st,2nd,3rd and 21st.', 'The first,second,third and twenty first.'],
    ]);

    test('the ONNX voice can read every ordinal (#425)', () => {
        const words = parseEnglishLexicon([
            'the DH AH0', 'one W AH1 N', 'zero Z IY1 R OW0', 'million M IH1 L Y AH0 N', 'millionth M IH1 L Y AH0 N TH',
            't T IY1', 'h EY1 CH', 'thousandth TH AW1 Z AH0 N TH',
        ].join('\n'));
        for (const number of ['0th', '1,000th', '1,000,000th']) {
            expect(() => phonemizeEnglish(speak(`The ${number} one.`), words)).not.toThrow();
        }
    });

    table('the end of a sentence is not an abbreviation (#356)', [
        ['He identifies as trans.'],
        ['He is trans. Smith said so.'],
        ['She ate a fig.'],
        ['I took the vitamin c. It helped.'],
        ['The answer is d.'],
        ['The answer is d. London is nice.'],
        ['She ate a fig. Then left.'],
        ['He took vitamin c. March was cold.'],
    ]);

    table('abbreviations before a number or a name (#356)', [
        ['See fig. 3, Fig. 4 and fig. IV.', 'See Figure 3, Figure 4 and Figure four.'],
        ['It is from c. 1550.', 'It is from circa 1550.'],
        ['He was a poet (d. 1849).', 'He was a poet (died 1849).'],
        ['Homer (trans. Smith) and Virgil (trans. by J. Lee).',
            'Homer (translated by Smith) and Virgil (translated by J. Lee).'],
        ['It is from the c. 5th century BC.', 'It is from the circa fifth century BC.'],
        ['It is from c. fourteenth century France.', 'It is from circa fourteenth century France.'],
        ['It began c. March 1849.', 'It began circa March 1849.'],
        ['He (d. March 1849) and she (d. London, 1849).', 'He (died March 1849) and she (died London, 1849).'],
        ['See fig. S1.', 'See Figure S 1.'],
        ['Homer. The Iliad. Trans. Robert Fagles.', 'Homer. The Iliad. translated by Robert Fagles.'],
        ['The Iliad, trans. J. Smith, 1990.', 'The Iliad, translated by J. Smith, 1990.'],
    ]);
});
