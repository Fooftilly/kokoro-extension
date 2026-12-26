/**
 * @jest-environment jsdom
 */
// Uses the packaged libraries rather than mocks, so rule-order bugs between
// compromise, the normalization rules and transliteration are visible.
import nlp from 'compromise';
import createDOMPurify from 'dompurify';
import { isEnglishVoice, processContent } from '../text-processor.js';

describe('text normalization regressions', () => {
    const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
    const saved = {};

    beforeAll(() => {
        for (const key of ['nlp', 'DOMPurify', 'transliterate']) saved[key] = window[key];
        window.nlp = nlp;
        window.DOMPurify = createDOMPurify(window);
        require('../transliteration-lite.js');
    });

    afterAll(() => {
        for (const [key, value] of Object.entries(saved)) window[key] = value;
    });

    const sentencesOf = (content) =>
        processContent([{ type: 'text', content }], segmenter).sentences;
    const speak = (content) => sentencesOf(content).map((s) => s.text).join(' ');

    describe('non-Latin sentences (#250)', () => {
        test.each([
            ['Cyrillic', 'Привет, мир. Это тест.', /^Privet, mir\. Eto test\.$/],
            ['Greek', 'Καλημέρα κόσμε.', /^Kalimera kosme\.$/],
            ['Japanese', '日本語の文章です。これはテストです。', /^日本語の文章です。 ?これはテストです。$/],
            ['Hindi', 'यह एक परीक्षण है।', /^यह एक परीक्षण है।$/],
        ])('keeps %s text', (_name, input, expected) => {
            expect(speak(input)).toMatch(expected);
        });

        test('keeps every sentence of a mixed paragraph in order', () => {
            expect(speak('Hello there. Привет, мир. Goodbye now.'))
                .toBe('Hello there. Privet, mir. Goodbye now.');
        });

        test('displays the same text that it speaks after merging', () => {
            const [sentence, ...rest] = sentencesOf('Hello there. Привет! ok then we go.');
            expect(rest).toHaveLength(0);
            expect(sentence.html).toBe('Hello there. Привет! ok then we go.');
            expect(sentence.sourceText).toBe('Hello there. Привет! ok then we go.');
        });

        test('displays a merged sentence in full across a dropped punctuation-only segment', () => {
            const [sentence] = sentencesOf('Hello there! *** ! ok then we go.');
            expect(sentence.html).toBe('Hello there! *** ! ok then we go.');
        });

        test('does not merge a paragraph of unspaced script into one sentence', () => {
            const one = '今日はとても天気が良いので公園まで歩いて行きました。';
            expect(sentencesOf(one.repeat(6))).toHaveLength(6);
        });

        test('still drops punctuation-only text', () => {
            expect(sentencesOf('* * *')).toHaveLength(0);
            expect(sentencesOf('…!?')).toHaveLength(0);
        });
    });

    describe('abbreviations (#251)', () => {
        test.each([
            'They flew to Sri Lanka.',
            'The JRE is required.',
            'I use VSCode daily.',
            'I use VS Code daily.',
            'Vsync is on.',
            'He sat.',
            'The couple will wed.',
            'The Earth orbits the Sun.',
        ])('leaves "%s" unchanged', (input) => {
            expect(speak(input)).toBe(input);
        });

        test('keeps the sentence break after a lowercase "sun."', () => {
            expect(speak('We sat in the sun. Then we left.')).toBe('We sat in the sun. Then we left.');
        });

        test('does not turn plural TVs into "versus"', () => {
            expect(speak('Old TVs are heavy.')).toBe('Old T Vs are heavy.');
        });

        test.each([
            ['Mr. Smith vs. Jones.', /Smith versus Jones/],
            ['Cats vs dogs.', /Cats versus dogs/],
            ['John Smith Jr. arrived.', /Smith Junior arrived/],
            ['John Smith Sr. arrived.', /Smith Senior arrived/],
            ['Plan for Mon. and Tue.', /Monday and Tuesday/],
            ['Closed Sat., Jan 3', /Saturday, January third/],
            ['The Fri. deadline moved.', /The Friday deadline/],
            ['The Tues. and Thurs. classes.', /The Tuesday and Thursday classes/],
            ['Team A Vs. Team B tonight.', /Team A versus Team B/],
            ['Plan A Vs Plan B compared.', /Plan A versus Plan B/],
        ])('still expands "%s"', (input, expected) => {
            expect(speak(input)).toMatch(expected);
        });
    });

    describe('hash cleanup (#252)', () => {
        test.each([
            ['Fixed in issue #123 last week.', 'Fixed in issue number 123 last week.'],
            ['He ranked #10 in the world.', 'He ranked number 10 in the world.'],
            ['C#-based tools.', 'C#-based tools.'],
            ['A claim.#fn1', 'A claim.'],
        ])('"%s" becomes "%s"', (input, expected) => {
            expect(speak(input)).toBe(expected);
        });
    });

    describe('number suffixes (#253)', () => {
        test.each([
            'The test ran for 30 s.',
            'Wait 20 s before retrying.',
            'Rated 1 in 10 people.',
            'We have 5 in total.',
            'Only 2 in stock.',
        ])('leaves "%s" unchanged', (input) => {
            expect(speak(input)).toBe(input);
        });

        test('does not take "2-in-1" for inches', () => {
            expect(speak('A 2-in-1 laptop.')).toBe('A 2 in 1 laptop.');
        });

        test.each([
            ['Music of the 1930s.', 'Music of the 19 thirties.'],
            ["Music of the '80s.", 'Music of the eighties.'],
            ['Music of the ’80s.', 'Music of the eighties.'],
            ['It is 12 in. long.', 'It is 12 inches long.'],
            ['It measures 12 in, roughly.', 'It measures 12 inches, roughly.'],
            ['Size 5 in x 7 in', 'Size 5 inches by 7 inches'],
            ['A 27in monitor.', 'A 27 inches monitor.'],
            ['It is 12in. long.', 'It is 12 inches long.'],
            ['A 24in. x 36in. print.', 'A 24 inches by 36 inches print.'],
            ['A 12-in pipe.', 'A 12 inches pipe.'],
            ['A 27IN screen.', 'A 27 inches screen.'],
            ['A 24inx36in poster.', 'A 24 inches by 36 inches poster.'],
            ['A 24x36in poster.', 'A 24 by 36 inches poster.'],
            ['Fits 10in-12in tablets.', 'Fits 10 inches to 12 inches tablets.'],
            ['Sizes 10in–12in fit.', 'Sizes 10 inches to 12 inches fit.'],
            ['Sizes 10in - 12in fit.', 'Sizes 10 inches to 12 inches fit.'],
            ['A 5in by 7in card.', 'A 5 inches by 7 inches card.'],
            ['He said "it is 12 in" today.', 'He said "it is 12 inches" today.'],
            ['The 6 in/15 cm pipe.', 'The 6 inches/15 centimeters pipe.'],
            ['The pipe is 12 in…', 'The pipe is 12 inches…'],
        ])('still expands "%s"', (input, expected) => {
            expect(speak(input)).toBe(expected);
        });
    });

    test('a dictionary word after "in" keeps it a preposition', () => {
        require('../pronunciation-dictionary.js');
        window.kokoroCustomPronunciations = {
            version: 1, rules: [{ match: 'stock', replacement: 'stawk', enabled: true }],
        };
        try {
            expect(speak('Only 2 in stock.')).toBe('Only 2 in stawk.');
        } finally {
            delete window.kokoroCustomPronunciations;
        }
    });

    describe('numeric dates (#254)', () => {
        test.each([
            ['Due 12-25-2023 at noon.', 'Due the twenty fifth of December, 2023 at noon.'],
            ['Due 12/25/2023 at noon.', 'Due the twenty fifth of December, 2023 at noon.'],
            ['Born 07-04-1990', 'Born the fourth of July, 1990'],
            ['Due 25.12.2023 at noon.', 'Due the twenty fifth of December, 2023 at noon.'],
            ['From 1990-2000 it grew.', 'From 1990 to 2 thousand it grew.'],
            ['Open 12/25-12/31/2023.', 'Open December twenty fifth to the thirty first of December, 2023.'],
            ['Open 1/5-1/10/2024.', 'Open January fifth to the tenth of January, 2024.'],
            ['Open 12/25 - 12/31/2023.', 'Open December twenty fifth to the thirty first of December, 2023.'],
            ['Open 24.12-31.12.2023.', 'Open 24.12 to the thirty first of December, 2023.'],
        ])('"%s" becomes "%s"', (input, expected) => {
            expect(speak(input)).toBe(expected);
        });
    });

    test.each([
        ['Живот', 'Život'],
        ['Чаша', 'Čaša'],
        ['Ђурђевак', 'Đurđevak'],
        ['Џип', 'Džip'],
        ['Ауто-пут', 'Auto-put'],
        ['Шест-седам', 'Šest-sedam'],
    ])('speaks %s the same as %s (#255)', (cyrillic, latin) => {
        expect(speak(`Hello ${cyrillic} here.`)).toBe(speak(`Hello ${latin} here.`));
    });

    test.each([
        ['It cost £3m.', 'It cost £3 million.'],
        ['It fell by $2.5m on Friday.', 'It fell by $2.5 million on Friday.'],
        ['They paid €3bn and $1,200M.', 'They paid €3 billion and $1,200 million.'],
        ['She earns $20k a year.', 'She earns $20 thousand a year.'],
        ['A £4 m loss and a ¥5tn debt.', 'A £4 million loss and a ¥5 trillion debt.'],
        ['A $5m-a-year job.', 'A $5 million a year job.'],
        ['There are 8bn people.', 'There are 8 billion people.'],
        ['There are 8BN people.', 'There are 8 billion people.'],
        ['It costs £5m/year.', 'It costs £5 million/year.'],
        // Not amounts
        ['It is 3m long.', 'It is 3 meters long.'],
        ['It is 3 m and 5km away.', 'It is 3 meters and 5 kilometers away.'],
        ['It cost $5 million.', 'It cost $5 million.'],
        ['Buy $5 M&M packs.', 'Buy $5 M&M packs.'],
    ])('speaks "%s" as "%s"', (input, expected) => {
        expect(speak(input)).toBe(expected);
    });

    test('both ends of a range of amounts are millions', () => {
        expect(speak('It costs £300m-£400m.')).toMatch(/^It costs £300 million\W+£400 million\.$/);
        expect(speak('It costs €3m–5m.')).toMatch(/^It costs €3 million\W+5 million\.$/);
    });

    test.each([
        ['This is a state-of-the-art design.', 'This is a state of the art design.'],
        ['We met one-to-one.', 'We met one to one.'],
        ['My brother-in-law is well-known.', 'My brother in law is well known.'],
    ])('replaces every hyphen in "%s" (#273)', (input, expected) => {
        expect(speak(input)).toBe(expected);
    });

    test.each([
        ['A state-of-the-art com-piler.', 'A state-of-the-art com-piler.'],
        ['A 20-year-old Boeing-747.', 'A 20 year-old Boeing 747.'],
    ])('keepWordHyphens leaves only hyphens between letters in "%s"', (input, expected) => {
        const [{ text }] = processContent([{ type: 'text', content: input }], segmenter,
            { keepWordHyphens: true }).sentences;
        expect(text).toBe(expected);
    });

    describe('a voice of another language (#407)', () => {
        const speakOther = content =>
            processContent([{ type: 'text', content }], segmenter, { isEnglish: false }).sentences.map(s => s.text).join(' ');

        test.each([
            'Il reçoit un garçon français.', 'Aujourd’hui, c’est l’été.', 'Le chapitre IV coûte 25 €.',
            'El niño pesa 5 kg.', 'La reunión es el 12/05/2024.', 'L’altro giorno', 'Il re Enrico VIII',
            'वजन 5 kg है।', 'क्\u200dष और क्ष', '—Hola —dijo el Sr. García a las 10:30, p. ej. el 3-4 de mayo.',
            'Fig. 2: 20 × 30 cm, 5 μm, 10 Ω, 3 °C.', '#España y C#', 'O nº 1 é 50% maior; ação, coração.',
            'これは5kgです。2024年12月5日。',
        ])('gets as written: %s', (text) => {
            expect(speakOther(text)).toBe(text);
        });

        test('gets numbers in the words of its language, but not where the user set a pronunciation (#447)', () => {
            window.kokoroCustomPronunciations = { version: 1, rules: [{ match: '5 kg', replacement: 'cinco kilos', enabled: true }] };
            try {
                const [sentence] = processContent([{ type: 'text', content: 'Pesa 5 kg y mide 3 km.' }], segmenter,
                    { isEnglish: false, voice: 'ef_dora' }).sentences;
                expect(sentence.text).toBe('Pesa cinco kilos y mide 3 kilómetros.');
                expect(sentence.sourceText).toBe('Pesa 5 kg y mide 3 km.');
            } finally {
                delete window.kokoroCustomPronunciations;
            }
        });

        test('gets Cyrillic and Greek in Latin letters', () => {
            expect(speakOther('«Живот» и λόγος.')).toBe('«Život» i logos.');
        });

        test('uses the pronunciation dictionary', () => {
            window.kokoroCustomPronunciations = { version: 1, rules: [{ match: 'IA', replacement: 'i a', enabled: true }] };
            try {
                expect(speakOther('La IA pesa 5 kg.')).toBe('La i a pesa 5 kg.');
            } finally {
                delete window.kokoroCustomPronunciations;
            }
        });

        test.each([
            ['af_heart', true], ['bm_george', true], ['ax_mine_tuned', true], ['myvoice', true], ['', true], [undefined, true],
            ['ef_dora', false], ['jf_alpha(3)+af_sky(9)', false], ['zm_yunxi', false], ['af_sky+zm_yunxi', true],
        ])('%s speaks English: %s', (voice, expected) => {
            expect(isEnglishVoice(voice)).toBe(expected);
        });
    });

    test('keepAccents leaves Latin accents and still transliterates other scripts', () => {
        const content = 'Façade, Zürich, Milošević and Живот.';
        const [{ text }] = processContent([{ type: 'text', content }], segmenter,
            { keepAccents: true }).sentences;
        expect(text).toBe('Façade, Zürich, Milošević and Život.');
        expect(speak(content)).toBe('Fachade, Zuerich, Miloshevitsh and Zhivot.');
    });

    /** Rows are "written => spoken", or only the text if it does not change. */
    const table = (name, rows) => test.each(rows)(`${name}: %s`, (row) => {
        const [input, expected = input] = row.split(' => ');
        expect(speak(input)).toBe(expected);
    });

    test('a title does not end a sentence (#385)', () => {
        const { sentences } = processContent([{ type: 'text', content: 'He asked Gov. Brown. He met Lt. Col. King and Gen. Hill.' }],
            segmenter);
        expect(sentences.map(({ text }) => text.trim())).toEqual(['He asked Gov. Brown.', 'He met Lt. Col. King and Gen. Hill.']);
    });

    test('"A4" stays one word for a voice that reads its letter (#386)', () => {
        const options = { keepWordHyphens: true };
        const say = (content) => processContent([{ type: 'text', content }], segmenter, options).sentences[0].text;
        expect(say('A4 paper and B52')).toBe('A4 paper and B 52');
        expect(speak('A4 paper')).toBe('A 4 paper');
        expect(say('Gates A12-15 and B12-15')).toBe('Gates A 12 to 15 and B 12 to 15');
    });

    table('fractions, ratings and addresses are not dates (#349)', [
        'About 2/3 of voters agreed. => About 2 thirds of voters agreed.',
        'Add 1/3 cup of sugar and 3/8 teaspoon of salt. => Add 1 third cup of sugar and 3 eighths teaspoon of salt.',
        'She rated it 8/10. => She rated it 8 out of 10.',
        'He gave 10/10, not 4/5. => He gave 10 out of 10, not 4 fifths.',
        'The tests passed 5/5 times. => The tests passed 5 out of 5 times.',
        'Only 7/10 of them scored 85/100. => Only 7 tenths of them scored 85 out of 100.',
        'A 9/10ths mile. => A 9 tenths mile.',
        'It took 99/100ths of a second. => It took 99 hundredths of a second.',
        'Cook until 3/4 full. => Cook until 3 quarters full.',
        'On 2/3 of all days it rained. => On 2 thirds of all days it rained.',
        'A 1/16 inch bolt, or 11/16 inch. => A 1/16 inch bolt, or 11/16 inch.',
        'See https://example.com/2024/05/12/post now. => See https://example.com/2024/05/12/post now.',
    ]);

    table('dates with a slash are still dates (#349)', [
        'It is due 02/05 or 12/25. => It is due February fifth or December twenty fifth.',
        'Open until 7/4. => Open until July fourth.',
        'Open until 4/15 this year. => Open until April fifteenth this year.',
        'Closed till 1/5 at noon. => Closed till January fifth at noon.',
        'On 5/6 we met. => On May sixth we met.',
        'The world after 9/11 changed. => The world after September eleventh changed.',
        '12/25-12/31/2023 => December twenty fifth to the thirty first of December, 2023',
        '1/5-1/10/2024 => January fifth to the tenth of January, 2024',
    ]);

    table('phone numbers and codes are not ranges (#352)', [
        'Call 555-123-4567. => Call 555 123 4567.',
        '1-800-555-0199 => 1 800 555 0199',
        'The CVE-2024-3094 bug. => The CVE 2024 3094 bug.',
        'ISBN 978-3-16-148410-0 => ISBN 978 3 16 148410 0',
    ]);

    table('ranges are still ranges (#352)', [
        '10-12 => 10 to 12',
        '1914-1918 => 1914 to 1918',
        'See pages 5–10. => See pages 5 to 10.',
        'c. 1550-1620 => circa 1550 to 1620',
        '350-250 BC => 350 to 250 BC',
        '350 bc - 250 bc => 350 bc to 250 bc',
        'the mid-1914-1918 years => the mid 1914 to 1918 years',
    ]);

    table('the verbs "may" and "march" are not months (#355)', [
        'Up to 20 may attend.', 'At least 12 may have died.', 'Figure 2 may help.', 'Protesters march 5 miles today.',
    ]);

    table('months next to a number are still dates (#355)', [
        'March 15th and May 5 => March fifteenth and May fifth',
        '5 May and february 5 => the fifth of May and February fifth',
        '5 of may and 12 march 2019 => the fifth of May and the twelfth of March, 2019',
    ]);

    table('initials are not Roman numerals (#379)', [
        'I. M. Pei designed the pyramid.', 'V. S. Naipaul wrote novels.',
        'W. V. Quine and C. V. Raman never met.', 'E. V. Debs ran. C. I. Lewis wrote.',
        'It ended. V. S. Naipaul wrote.',
        'I — THE HISTORICAL BACKGROUND => one , THE HISTORICAL BACKGROUND',
        'II. Part => two. Part',
        'IV. Results => four. Results',
        'V. Results => five. Results',
        'I. U.S. policy => one. U.S. policy',
    ]);

    table('degrees, states, recipes and editions have no scholarly abbreviations (#380)', [
        'He holds a B.Sc. in physics.', 'She lives in San Diego, CA. Her brother lives in Miami, FL.',
        'They met in Charleston, SC.', 'Add 16 fl. oz of water.', 'Logic (2nd ed.). Oxford. => Logic (second ed.). Oxford.',
        'She teaches special ed. and gym.', 'He has a high EQ. She does too.',
    ]);

    table('scholarly abbreviations are still expanded (#380)', [
        'It dates from ca. 1550. => It dates from circa 1550.',
        'Ca. 1550 it burned. => circa 1550 it burned.',
        'The poet (fl. 1200) sang. => The poet (flourished 12 hundred) sang.',
        'See Eq. 4 and eq. (5). => See Equation 4 and Equation (5).',
        'As in Eq. (A4), Eq. S5 and Eq. [6], it holds. => As in Equation (A 4), Equation S 5 and Equation [6], it holds.',
        'Works (ed. A. Smith), and Letters, ed. A. J. Ayer. => Works (edited by A. Smith), and Letters, edited by A. J. Ayer.',
        'Works (ed. Smith) and Letters, ed. by J. Lee. => Works (edited by Smith) and Letters, edited by J. Lee.',
    ]);

    table('an amount after a month is not a day (#381)', [
        'In June 2.5 million people visited the park.', 'In March 25% of voters were undecided.',
        'In August 10,000 people marched.', 'In May 5 million came, and in July 20 percent left.',
        'It is February 5. => It is February fifth.',
        'On February 5 and 25 => On February fifth and twenty fifth',
        'On May 5, 2023 => On the fifth of May, 2023',
        'We met on June 2. => We met on June second.',
    ]);

    table('decimals with four digits stay (#382)', [
        'The euro rose to 1.1200 against the dollar.', 'The ratio was 0.5000.', 'The correlation was 0.1305.',
        'In 1905, 1000 languages, 1600 and $1500. => In 19 o 5, 1 thousand languages, 16 hundred and $15 hundred.',
    ]);

    table('only one has a unit in the singular (#383)', [
        'It weighs 2.1 kg. => It weighs 2.1 kilograms.',
        'It is 5.1 km away. => It is 5.1 kilometers away.',
        'It takes 1,001 kg of steel. => It takes 1,001 kilograms of steel.',
        'It is 1 kg or 21 kg. => It is 1 kilogram or 21 kilograms.',
    ]);
});
