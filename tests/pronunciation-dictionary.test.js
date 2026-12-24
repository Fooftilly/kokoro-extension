/**
 * @jest-environment node
 *
 * User pronunciation dictionary helpers (#200).
 */

const Dict = require('../pronunciation-dictionary.js');

describe('pronunciation-dictionary (#200)', () => {
    test('normalizeStored upgrades a legacy flat map', () => {
        const stored = Dict.normalizeStored({
            Hegel: '[Hegel](/hay-gel/)',
            Gramsci: 'gram shee',
        });
        expect(stored.version).toBe(1);
        expect(stored.rules).toHaveLength(2);
        expect(stored.rules.map((r) => r.match).sort()).toEqual(['Gramsci', 'Hegel']);
        expect(stored.rules.every((r) => r.enabled && r.wordBoundary)).toBe(true);
    });

    test('normalizeStored accepts versioned rules and drops invalid entries', () => {
        const stored = Dict.normalizeStored({
            version: 1,
            rules: [
                { id: 'a', match: 'SQL', replacement: 'sequel', enabled: true, caseSensitive: true, wordBoundary: true },
                { id: 'bad', match: '', replacement: 'x' },
                { match: 'AI', replacement: 'A I', enabled: false },
            ],
        });
        expect(stored.rules).toHaveLength(2);
        expect(stored.rules.find((r) => r.match === 'AI').enabled).toBe(false);
        expect(stored.rules.find((r) => r.match === 'SQL').caseSensitive).toBe(true);
    });

    test('validateRule rejects empty, oversized, and control characters', () => {
        expect(Dict.validateRule({ match: '', replacement: 'x' }).ok).toBe(false);
        expect(Dict.validateRule({ match: 'ok', replacement: '' }).ok).toBe(false);
        expect(Dict.validateRule({
            match: 'x'.repeat(Dict.MAX_MATCH_LEN + 1),
            replacement: 'y',
        }).ok).toBe(false);
        expect(Dict.validateRule({ match: 'hi\n', replacement: 'hello' }).ok).toBe(false);
        expect(Dict.validateRule({ match: 'Hegel', replacement: 'hay gel' }).ok).toBe(true);
    });

    test('upsertRule rejects duplicate matches under the same case policy', () => {
        let rules = [];
        const first = Dict.validateRule({ match: 'SQL', replacement: 'sequel', caseSensitive: false });
        const inserted = Dict.upsertRule(rules, first.rule);
        expect(inserted.ok).toBe(true);
        rules = inserted.rules;
        const dup = Dict.validateRule({ match: 'sql', replacement: 'S Q L', caseSensitive: false });
        const result = Dict.upsertRule(rules, dup.rule);
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/duplicate/i);
    });

    test('applyRules uses word boundaries, longest match first, and skips disabled rules', () => {
        const { rules } = Dict.normalizeStored({
            version: 1,
            rules: [
                { match: 'AI', replacement: 'A I', enabled: true, caseSensitive: true, wordBoundary: true },
                { match: 'OpenAI', replacement: 'open A I', enabled: true, caseSensitive: true, wordBoundary: true },
                { match: 'skip', replacement: 'GONE', enabled: false, caseSensitive: false, wordBoundary: true },
            ],
        });
        expect(Dict.applyRules('OpenAI and AI skip me', rules)).toBe('open A I and A I skip me');
    });

    test('applyRules does not re-apply replacements (no loops)', () => {
        const { rules } = Dict.normalizeStored({
            version: 1,
            rules: [
                { match: 'a', replacement: 'aa', enabled: true, caseSensitive: false, wordBoundary: false },
            ],
        });
        expect(Dict.applyRules('a', rules)).toBe('aa');
    });

    test.each([
        ['Cyrillic', 'Београд и град', 'град', 'Београд и X'],
        ['Romanian comma-below letters', 'Anaș and Ana', 'Ana', 'Anaș and X'],
        ['combining marks', 'Cafe\u0301 and Cafe', 'Cafe', 'Cafe\u0301 and X'],
        ['letters outside the basic plane', '\u{10400}cat cat\u{10400} cat', 'cat', '\u{10400}cat cat\u{10400} X'],
        ['scripts without spaces', '私は東京に住む', '東京', '私はXに住む'],
        ['Latin beside Chinese', 'SQL数据库', 'SQL', 'X数据库'],
    ])('whole-word rules respect %s', (_name, text, match, expected) => {
        expect(Dict.applyRules(text, [
            { match, replacement: 'X', enabled: true, wordBoundary: true },
        ])).toBe(expected);
    });

    test('applyRules respects case sensitivity', () => {
        const { rules } = Dict.normalizeStored({
            version: 1,
            rules: [
                { match: 'US', replacement: 'United States', enabled: true, caseSensitive: true, wordBoundary: true },
            ],
        });
        expect(Dict.applyRules('us and US', rules)).toBe('us and United States');
    });

    test.each([
        ['a curly apostrophe', "don't", 'I don\u2019t know.', 'I X know.'],
        ['a straight apostrophe', 'O\u2019Brien', "Say O'Brien.", 'Say X.'],
        ['curly quotes', '"big" cat', 'A \u201Cbig\u201D cat.', 'A X.'],
        ['a no-break space', 'Nguyen Van', 'See Nguyen\u00A0Van.', 'See X.'],
        ['a line break with indentation', 'Nguyen Van', 'See Nguyen\n    Van.', 'See X.'],
        ['a no-break hyphen', 'e-mail', 'An e\u2011mail.', 'An X.'],
        ['an accent stored as its own character', 'Caf\u00E9', 'The Cafe\u0301 is open.', 'The X is open.'],
        ['an accent typed as its own character', 'Cafe\u0301', 'The Caf\u00E9 is open.', 'The X is open.'],
    ])('a rule matches text written with %s', (_name, match, text, expected) => {
        for (const caseSensitive of [true, false]) {
            const { rule } = Dict.validateRule({ match, replacement: 'X', caseSensitive });
            expect(Dict.applyRules(text, [rule])).toBe(expected);
        }
    });

    test('a rule still tells different characters apart', () => {
        const rule = (match, options) =>
            Dict.validateRule({ match, replacement: 'X', ...options }).rule;
        expect(Dict.applyRules('Cafe, a\u2013b, ab', [rule('Caf\u00E9'), rule('a-b')]))
            .toBe('Cafe, a\u2013b, ab');
        // Signs with a meaning in patterns are plain text in a rule.
        expect(Dict.applyRules('C++ (a.b) axb [c]', [rule('C++'), rule('a.b'), rule('[c]')]))
            .toBe('X (X) axb X');
    });

    test('rules work next to letters that take two code units', () => {
        const { rule } = Dict.validateRule({ match: 'cat', replacement: 'X' });
        expect(Dict.applyRules('\u{1F600}cat \u{1D400}cat cat\u{1F600}', [rule]))
            .toBe('\u{1F600}X \u{1D400}cat X\u{1F600}');
    });

    test('exportJson / importJson round-trip with size and conflict checks', () => {
        const { rules } = Dict.normalizeStored({ Hegel: 'hay gel' });
        const json = Dict.exportJson(rules);
        const parsed = JSON.parse(json);
        expect(parsed.version).toBe(1);
        expect(parsed.rules).toHaveLength(1);

        const imported = Dict.importJson(json);
        expect(imported.ok).toBe(true);
        expect(imported.rules).toHaveLength(1);

        expect(Dict.importJson('{').ok).toBe(false);
        expect(Dict.importJson('x'.repeat(Dict.MAX_IMPORT_CHARS + 1)).ok).toBe(false);
    });

    test('importJson gives rules that share an id distinct ids', () => {
        const result = Dict.importJson(JSON.stringify({ rules: [
            { id: 'same', match: 'SQL', replacement: 'sequel' },
            { id: 'same', match: 'GIF', replacement: 'jif' },
        ] }));
        expect(result.ok).toBe(true);
        expect(Dict.removeRule(result.rules, 'same').map((r) => r.match)).toEqual(['GIF']);
    });

    test.each([
        ['apostrophes', "don't", 'Don\u2019t'],
        ['spaces', 'New York', 'New\u00a0York'],
        ['accents', 'Caf\u00e9', 'Cafe\u0301'],
        ['hyphens', 'e-mail', 'e\u2011mail'],
        ['quotation marks', '"Q"', '\u201cQ\u201d'],
    ])('a rule that matches the same text with other %s is a duplicate', (_name, one, other) => {
        const rule = (match) => ({ id: match, match, replacement: 'x' });
        const { rules } = Dict.upsertRule([], rule(one));
        expect(Dict.upsertRule(rules, rule(other))).toMatchObject({ ok: false, rules });
        expect(Dict.importJson(JSON.stringify({ rules: [rule(one), rule(other)] })).ok).toBe(false);
        // Rules saved before this check stay, and can be switched off.
        const saved = Dict.normalizeStored({ rules: [rule(one), rule(other)] }).rules;
        expect(saved).toHaveLength(2);
        const off = Dict.upsertRule(saved, { ...saved[1], enabled: false });
        expect(off.ok).toBe(true);
        expect(off.rules[1].enabled).toBe(false);
    });

    test('importJson reports duplicate conflicts inside the payload', () => {
        const payload = JSON.stringify({
            version: 1,
            rules: [
                { match: 'SQL', replacement: 'sequel', enabled: true, caseSensitive: false, wordBoundary: true },
                { match: 'sql', replacement: 'S Q L', enabled: true, caseSensitive: false, wordBoundary: true },
            ],
        });
        const result = Dict.importJson(payload);
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/duplicate|conflict/i);
    });

    test('backendSupportNote keeps ONNX fail-closed and never promises arbitrary G2P', () => {
        expect(Dict.backendSupportNote('fastapi')).toMatch(/FastAPI|server/i);
        expect(Dict.backendSupportNote('mediapipe')).toMatch(/MediaPipe/i);
        const onnx = Dict.backendSupportNote('onnx');
        expect(onnx).toMatch(/fails? closed|dictionary|CMUdict/i);
        expect(onnx).not.toMatch(/arbitrary text is fully supported/i);
    });

    test('buildTestSample applies rules for preview text', () => {
        const { rules } = Dict.normalizeStored({ Hegel: 'hay gel' });
        expect(Dict.buildTestSample('Hegel argued that…', rules)).toBe('hay gel argued that…');
    });
});
