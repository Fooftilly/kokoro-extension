import { sayNumbersInLanguageOf } from '../other-language-numbers.js';

const SPANISH = 'ef_dora';
const FRENCH = 'ff_siwis';
const ITALIAN = 'if_sara';
const PORTUGUESE = 'pf_dora';

describe('sayNumbersInLanguageOf (#447)', () => {
    test.each([
        // Numbers
        [SPANISH, 'Hay 1.500 personas.', 'Hay 1500 personas.'],
        [SPANISH, 'Son 1.234,56 metros.', 'Son 1234 coma 56 metros.'],
        [SPANISH, '1.500, 2.500 y 1.234.567', '1500, 2500 y 1234567'],
        [SPANISH, 'Un 3,5 % (0,125).', 'Un 3 coma 5 % (0 coma 125).'],
        [FRENCH, '1\u202f500 pages, 2,05 fois', '1500 pages, 2 virgule 05 fois'],
        [ITALIAN, 'Sono 12.500, il 3,5.', 'Sono 12500, il 3 virgola 5.'],
        [PORTUGUESE, 'São 1.500 pessoas.', 'São 1500 pessoas.'],
        [SPANISH, '−5 y 5 − 3, un -0,8 %, 3-5 %', 'menos 5 y 5 − 3, un menos 0 coma 8 %, 3-5 %'],
        // Amounts
        [SPANISH, 'Cuesta 25,50 €.', 'Cuesta 25 euros con 50 céntimos.'],
        [SPANISH, '1 €, 0,50 €, 25,00 €, 2,5 €', 'un euro, 50 céntimos, 25 euros, 2 coma 5 euros'],
        [SPANISH, '$5, $1,500 y US$ 1,500.05', '5 dólares, 1500 dólares y 1500 dólares con 5 centavos'],
        [SPANISH, 'US$ 5 millones, 2,5 mil millones €', '5 millones de dólares, 2 coma 5 mil millones de euros'],
        [SPANISH, '10-20 € en 2024, 500 ¥', '10-20 euros en 2024, 500 yenes'],
        [FRENCH, '1 500 € et 25,50 €', '1500 euros et 25 euros et 50 centimes'],
        [FRENCH, '5 millions €, 3 milliards $', "5 millions d'euros, 3 milliards de dollars"],
        [ITALIAN, '25,50 €, £1, 5 mila €', '25 euro e 50 centesimi, una sterlina, 5 mila euro'],
        [PORTUGUESE, 'R$ 25,50, R$1, US$ 5', '25 reais e 50 centavos, um real, 5 dólares'],
        [PORTUGUESE, 'R$ 2,5 bilhões, 5 mil €, £ 2', '2 vírgula 5 bilhões de reais, 5 mil euros, duas libras'],
        [FRENCH, 'Le menu coûte 12 € 50, 15 $ 2 plats', 'Le menu coûte 12 euros 50, 15 dollars 2 plats'],
        [ITALIAN, 'Biglietto 10 € 2 persone, costa € 1.500', 'Biglietto 10 euro 2 persone, costa 1500 euro'],
        [SPANISH, '10 € 20 € 30 €, 3 $ 5', '10 euros 20 euros 30 euros, 3 5 dólares'],
        [PORTUGUESE, '3 R$ 5', '3 5 reais'],
        [PORTUGUESE, 'US$ 511 bi, R$ 5 mi, U$ 3, USD$ 4', '511 bilhões de dólares, 5 milhões de reais, 3 dólares, 4 dólares'],
        [PORTUGUESE, 'R$ 200 mil reais, US$ 50 milhões de dólares', '200 mil reais, 50 milhões de dólares'],
        // Units
        [FRENCH, "3 l d'eau, 5 m d’eau", "3 litres d'eau, 5 mètres d’eau"],
        [SPANISH, 'A 100 km/h, 1 kg y 1.200 m².', 'A 100 kilómetros por hora, un kilogramo y 1200 metros cuadrados.'],
        [SPANISH, 'Hace -5 °C, 3-5 km', 'Hace menos 5 grados Celsius, 3-5 kilómetros'],
        [FRENCH, '0,5 km, 10 min, 1 h, 10 m/s', '0 virgule 5 kilomètres, 10 minutes, une heure, 10 mètres par seconde'],
        [ITALIAN, '100 km/h, 3 kg, 1 h', "100 chilometri all'ora, 3 chilogrammi, un'ora"],
        [PORTUGUESE, '3 kg, 5 m³, 2 h', '3 quilogramas, 5 metros cúbicos, duas horas'],
        // Dates
        [SPANISH, 'El 24/12/2026.', 'El 24 de diciembre de 2026.'],
        [FRENCH, 'le 01/05/2026, le 02.05.2026', 'le 1er mai 2026, le 2 mai 2026'],
        [ITALIAN, 'Il 1/5/2026, il 24-12-2026', 'Il primo maggio 2026, il 24 dicembre 2026'],
        [PORTUGUESE, 'Em 01/05/2026', 'Em 1º de maio de 2026'],
        // Times
        [SPANISH, 'A las 14.30 h, 14:30 h', 'A las 14:30 horas, 14:30 horas'],
        [FRENCH, 'À 14h30, 14 h 05, 1h30, 14 h.', 'À 14 heures 30, 14 heures 05, une heure 30, 14 heures.'],
        [ITALIAN, 'Alle 14.30', 'Alle 14:30'],
        [PORTUGUESE, 'Às 14h30min, 2h', 'Às 14 horas e 30, duas horas'],
        [PORTUGUESE, 'Às 15h00 e às 18h49', 'Às 15 horas e às 18 horas e 49'],
        [ITALIAN, 'alle 12.00, alle 13.05', 'alle 12, alle 13:05'],
        [SPANISH, 'a las 15:00 h', 'a las 15 horas'],
        // French ordinals
        [FRENCH, 'Le XIVe siècle, la Ve République, au XXe, du Xe au XIe siècle.', 'Le quatorzième siècle, la cinquième République, au vingtième, du dixième au onzième siècle.'],
        [FRENCH, 'le 19e-20e siècle', 'le dix-neuvième-vingtième siècle'],
        [FRENCH, 'le 2e, le 21ème, le 22e, le 39e, le 30e, le 45e',
            'le deuxième, le vingt-et-unième, le vingt-deuxième, le trente-neuvième, le trentième, le 45ième'],
    ])('%s: %s', (voice, text, expected) => {
        expect(sayNumbersInLanguageOf(text, voice)).toBe(expected);
    });

    test.each([
        [SPANISH, '1,500 personas'], // 1.5 in Spain, 1500 in Mexico
        [SPANISH, 'los puntos 1,2,3 y 1.2.3'],
        [SPANISH, 'v1.2.3, 192.168.1.1, 192.168.100.200'],
        [SPANISH, '1.234e-5, 1.234E5, 1,5e3 y 1.234,5e+3'],
        [FRENCH, '2e-5, 5e+3, 2e−5, 12e-10'],
        [SPANISH, '03/04/26, 12/24/2026, 2026-12-24'],
        [SPANISH, 'US$ 5 M, $5 k, £38m, 5G, 4 GB, 5 kg/día, src/5 m/x, B2B'],
        [ITALIAN, 'art. 14.30, 1°, R$ 5'],
        [FRENCH, 'Le roi François Ier, le Xe est un gaz, 1er, XXIL'],
        [FRENCH, "En 1789 l'Assemblée, en 2005 m’a dit, 14 h'"],
        [ITALIAN, "Nel 1861 l'Italia, nel 2020 l’azienda, dal 1992 l ' industria"],
        ['jf_alpha', '5 kg, 25,50 €'], ['hf_alpha', '5 kg'], ['zf_xiaobei', '5 kg'], ['af_heart', '5 kg'],
        ['', '5 kg'], [undefined, '5 kg'],
    ])('%s: as written: %s', (voice, text) => {
        expect(sayNumbersInLanguageOf(text, voice)).toBe(text);
    });

    test('the first voice of a server mix decides', () => {
        expect(sayNumbersInLanguageOf('3 kg', ' pf_dora(2)+ef_dora(5)')).toBe('3 quilogramas');
    });
});
