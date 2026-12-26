import { createReadingPace, describeTimeLeft } from '../time-left.js';

describe('time left (#414)', () => {
    test.each([
        [0, 'less than 1 min left'],
        [49, 'less than 1 min left'],
        [50, 'about 1 min left'],
        [89, 'about 1 min left'],
        [90, 'about 2 min left'],
        [724, 'about 12 min left'],
        [59.4 * 60, 'about 59 min left'],
        [59.6 * 60, 'about 1 h left'],
        [78 * 60, 'about 1 h 20 min left'],
        [118 * 60, 'about 2 h left'],
    ])('%d seconds: %s', (seconds, text) => {
        expect(describeTimeLeft(seconds)).toBe(text);
    });

    test('the typical pace gives way to the pace of the voice', () => {
        const pace = createReadingPace();
        pace.useVoice('a');
        expect(pace.secondsFor(1500, 1)).toBeCloseTo(100);
        expect(pace.secondsFor(1500, 2)).toBeCloseTo(50);
        pace.add('x'.repeat(100), 10); // 10 characters a second
        const afterOne = pace.secondsFor(1500, 1);
        expect(afterOne).toBeGreaterThan(100);
        expect(afterOne).toBeLessThan(120); // one sentence does not make it jump
        for (let i = 0; i < 100; i++) pace.add('x'.repeat(100), 10);
        expect(pace.secondsFor(1500, 1)).toBeCloseTo(150, -1);

        pace.useVoice('a');
        expect(pace.secondsFor(1500, 1)).toBeGreaterThan(145);
        pace.useVoice('b');
        expect(pace.secondsFor(1500, 1)).toBeCloseTo(100);
    });

    test('audio without a known length does not count', () => {
        const pace = createReadingPace();
        for (const duration of [Number.NaN, Infinity, 0, -1, undefined]) pace.add('x'.repeat(1000), duration);
        pace.add('', 100);
        pace.add(undefined, 100);
        expect(pace.secondsFor(1500, 1)).toBeCloseTo(100);
        expect(pace.secondsFor(1500, Number.NaN)).toBeCloseTo(100);
    });
});
