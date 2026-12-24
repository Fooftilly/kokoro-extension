// User-editable pronunciation dictionary (#200).
// Classic script for popup/overlay + CommonJS for Jest. No network I/O.
(function () {
    'use strict';

    const SCHEMA_VERSION = 1;
    const MAX_RULES = 200;
    const MAX_MATCH_LEN = 80;
    const MAX_REPLACEMENT_LEN = 200;
    const MAX_IMPORT_CHARS = 64 * 1024;
    /**
     * storage.sync allows 8,192 bytes per item, counting the key and the JSON
     * value. Keep some headroom because browsers may escape characters.
     */
    const MAX_SYNC_ITEM_BYTES = 8000;
    const TOO_LARGE_MESSAGE =
        'The dictionary is too large for browser sync storage. Shorten or remove some rules.';
    /**
     * Word characters for boundary checks: letters, combining marks and digits.
     * Scripts written without spaces between words are left out, because a
     * whole-word rule could otherwise never match inside a sentence.
     */
    const WORD_CHAR_RE = /[\p{L}\p{M}\p{N}]/u;
    const UNSPACED_SCRIPT_RE = new RegExp('[' + [
        'Han', 'Hiragana', 'Katakana', 'Thai', 'Lao', 'Khmer', 'Myanmar',
    ].map((script) => '\\p{Script_Extensions=' + script + '}').join('') + ']', 'u');

    function newRuleId() {
        return 'r_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    }

    function isNonEmptyString(value) {
        return typeof value === 'string' && value.length > 0;
    }

    function hasControlChars(value) {
        for (let i = 0; i < value.length; i++) {
            const code = value.charCodeAt(i);
            if (code <= 0x08 || code === 0x0B || code === 0x0C ||
                (code >= 0x0E && code <= 0x1F) || code === 0x7F) {
                return true;
            }
        }
        return false;
    }

    function duplicateKey(match, caseSensitive) {
        return caseSensitive ? `cs:${match}` : `ci:${match.toLowerCase()}`;
    }

    function coerceBool(value, fallback) {
        return typeof value === 'boolean' ? value : fallback;
    }

    /**
     * Validate and normalize one rule. Does not check duplicates against a list.
     * @returns {{ ok: true, rule: object } | { ok: false, error: string }}
     */
    function validateRule(partial) {
        if (!partial || typeof partial !== 'object') {
            return { ok: false, error: 'Rule must be an object.' };
        }
        const rawMatch = typeof partial.match === 'string' ? partial.match : '';
        const rawReplacement = typeof partial.replacement === 'string' ? partial.replacement : '';
        if (hasControlChars(rawMatch) || hasControlChars(rawReplacement) ||
            /\n|\r/.test(rawMatch) || /\n|\r/.test(rawReplacement)) {
            return { ok: false, error: 'Control characters and newlines are not allowed.' };
        }
        const match = rawMatch.trim();
        const replacement = rawReplacement.trim();
        if (!match) return { ok: false, error: 'Match text is required.' };
        if (!replacement) return { ok: false, error: 'Replacement text is required.' };
        if (match.length > MAX_MATCH_LEN) {
            return { ok: false, error: `Match text exceeds ${MAX_MATCH_LEN} characters.` };
        }
        if (replacement.length > MAX_REPLACEMENT_LEN) {
            return { ok: false, error: `Replacement exceeds ${MAX_REPLACEMENT_LEN} characters.` };
        }
        const rule = {
            id: isNonEmptyString(partial.id) ? partial.id : newRuleId(),
            match,
            replacement,
            enabled: coerceBool(partial.enabled, true),
            caseSensitive: coerceBool(partial.caseSensitive, false),
            wordBoundary: coerceBool(partial.wordBoundary, true),
        };
        return { ok: true, rule };
    }

    function rulesFromLegacyMap(map) {
        const rules = [];
        for (const [match, replacement] of Object.entries(map)) {
            if (match === 'version' || match === 'rules') continue;
            const result = validateRule({
                match,
                replacement: typeof replacement === 'string' ? replacement : '',
                enabled: true,
                caseSensitive: false,
                wordBoundary: true,
            });
            if (result.ok) rules.push(result.rule);
        }
        return rules;
    }

    /**
     * Normalize sync-storage customPronunciations (legacy map or versioned object).
     * Invalid entries are dropped; never throws.
     */
    function normalizeStored(raw) {
        let rules = [];
        if (Array.isArray(raw)) {
            rules = raw;
        } else if (raw && typeof raw === 'object' && Array.isArray(raw.rules)) {
            rules = raw.rules;
        } else if (raw && typeof raw === 'object') {
            rules = rulesFromLegacyMap(raw);
        }

        const out = [];
        const seen = new Set();
        for (const entry of rules) {
            if (out.length >= MAX_RULES) break;
            const result = validateRule(entry);
            if (!result.ok) continue;
            const key = duplicateKey(result.rule.match, result.rule.caseSensitive);
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(result.rule);
        }
        return { version: SCHEMA_VERSION, rules: out };
    }

    function serializeForStorage(rules) {
        const normalized = normalizeStored({ version: SCHEMA_VERSION, rules: rules || [] });
        return normalized;
    }

    /** True when the serialized dictionary fits in one storage.sync item. */
    function fitsSyncStorage(payload, key = 'customPronunciations') {
        // Chrome stores "<" as a six-byte escape.
        const json = JSON.stringify(payload).replace(/</g, '\\u003C');
        return new TextEncoder().encode(key + json).length <=
            MAX_SYNC_ITEM_BYTES;
    }

    /**
     * Insert or update by id. Rejects duplicate match keys for a different id.
     * @returns {{ ok: true, rules: object[] } | { ok: false, error: string, rules: object[] }}
     */
    function upsertRule(rules, rule) {
        const list = Array.isArray(rules) ? rules.slice() : [];
        const validated = validateRule(rule);
        if (!validated.ok) return { ok: false, error: validated.error, rules: list };

        const next = validated.rule;
        const key = sameTextKey(next);
        const existingIdx = list.findIndex((r) => r.id === next.id);
        const previousKey = existingIdx >= 0 ? sameTextKey(list[existingIdx]) : null;

        for (let i = 0; i < list.length; i++) {
            // Two saved rules can be alike from before; both can still be changed.
            if (existingIdx === i || key === previousKey) continue;
            if (sameTextKey(list[i]) === key) {
                return {
                    ok: false,
                    error: `Duplicate match for "${next.match}".`,
                    rules: list,
                };
            }
        }

        if (existingIdx >= 0) {
            list[existingIdx] = next;
        } else {
            if (list.length >= MAX_RULES) {
                return {
                    ok: false,
                    error: `At most ${MAX_RULES} pronunciation rules are allowed.`,
                    rules: list,
                };
            }
            list.push(next);
        }
        return { ok: true, rules: list };
    }

    function removeRule(rules, id) {
        return (Array.isArray(rules) ? rules : []).filter((r) => r.id !== id);
    }

    function isWordChar(ch) {
        return typeof ch === 'string' && WORD_CHAR_RE.test(ch) && !UNSPACED_SCRIPT_RE.test(ch);
    }

    /** Characters that people and typesetting programs write in more than one way. */
    const VARIANT_CLASSES = ["['\\u2018\\u2019\\u02BC]", '["\\u201C\\u201D]', '[-\\u2010\\u2011]'];
    const VARIANTS = VARIANT_CLASSES.map((source) => new RegExp(source));

    function charPattern(char) {
        const variant = VARIANTS.findIndex((re) => re.test(char));
        if (variant !== -1) return VARIANT_CLASSES[variant];
        // Accents can be stored as characters of their own ("e" + U+0301).
        const decomposed = char.normalize('NFD');
        if (decomposed !== char) return `(?:${char}|${decomposed})`;
        return char.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
    }

    /** The same for two rules that match the same text, however it is typed. */
    function sameTextKey({ match, caseSensitive }) {
        const text = Array.from(match.normalize('NFC').replace(/\s+/g, ' '), (char) => {
            const variant = VARIANTS.findIndex((re) => re.test(char));
            return variant === -1 ? char : '\'"-'[variant];
        }).join('');
        return duplicateKey(text, caseSensitive);
    }

    /**
     * A pattern for the literal text of a rule, to be tried at one position.
     * A space stands for any white space, because pages also use no-break
     * spaces and line breaks between words.
     */
    function matchPattern({ match, caseSensitive }) {
        const source = match.normalize('NFC').split(/\s+/)
            .map((part) => Array.from(part, charPattern).join('')).join('\\s+');
        return new RegExp(source, caseSensitive ? 'uy' : 'iuy');
    }

    function respectsBoundary(text, index, length, wordBoundary) {
        if (!wordBoundary) return true;
        // Take whole code points: some letters are stored as two code units.
        const before = Array.from(text.slice(Math.max(0, index - 2), index)).pop();
        const [after] = text.slice(index + length, index + length + 2);
        if (before && isWordChar(before)) return false;
        if (after && isWordChar(after)) return false;
        return true;
    }

    /**
     * Apply enabled rules in one left-to-right pass.
     * At each index, the longest matching rule wins (deterministic precedence).
     * Replacements are copied as-is and are not scanned again (no loops).
     */
    function applyRules(text, rules) {
        return replaceMatches(text, rules, (rule) => rule.replacement);
    }

    /**
     * Swap each match for one private-use character, so that text normalization
     * can run without changing either the match or its replacement.
     * `restore` then puts the replacements in.
     * @returns {{ text: string, restore: (text: string) => string }}
     */
    function protectMatches(text, rules) {
        const PRIVATE_USE = /[\uE000-\uF8FF]/g;
        const source = typeof text === 'string' ? text : '';
        // Private-use characters already in the text could be taken for ours.
        if (source.search(PRIVATE_USE) !== -1) {
            return { text: applyRules(source, rules), restore: (value) => value };
        }
        const replacements = [];
        const protectedText = replaceMatches(source, rules, (rule) => {
            const code = 0xE000 + replacements.length;
            if (code > 0xF8FF) return rule.replacement;
            replacements.push(rule.replacement);
            return String.fromCharCode(code);
        });
        return {
            text: protectedText,
            restore: (value) => value.replace(PRIVATE_USE, (char) =>
                replacements[char.charCodeAt(0) - 0xE000] ?? char),
        };
    }

    function replaceMatches(text, rules, replacementFor) {
        if (typeof text !== 'string' || !text) return text || '';
        const enabled = (Array.isArray(rules) ? rules : [])
            .filter((r) => r && r.enabled && isNonEmptyString(r.match) && isNonEmptyString(r.replacement))
            .slice()
            .sort((a, b) => b.match.length - a.match.length || a.match.localeCompare(b.match));

        if (enabled.length === 0) return text;

        const patterns = enabled.map(matchPattern);
        let out = '';
        let i = 0;
        while (i < text.length) {
            let length = 0;
            const hit = enabled.find((rule, index) => { // already longest-first
                patterns[index].lastIndex = i;
                length = patterns[index].exec(text)?.[0].length || 0;
                return length > 0 && respectsBoundary(text, i, length, rule.wordBoundary !== false);
            });
            if (hit) {
                out += replacementFor(hit);
                i += length;
            } else {
                const char = String.fromCodePoint(text.codePointAt(i));
                out += char;
                i += char.length;
            }
        }
        return out;
    }

    function buildTestSample(sampleText, rules) {
        return applyRules(sampleText, rules);
    }

    function exportJson(rules) {
        const payload = serializeForStorage(rules);
        return JSON.stringify(payload, null, 2);
    }

    /**
     * Parse and validate an import payload.
     * @returns {{ ok: true, rules: object[] } | { ok: false, error: string }}
     */
    function importJson(text) {
        if (typeof text !== 'string') {
            return { ok: false, error: 'Import must be a JSON string.' };
        }
        if (text.length > MAX_IMPORT_CHARS) {
            return { ok: false, error: `Import exceeds ${MAX_IMPORT_CHARS} characters.` };
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            return { ok: false, error: 'Invalid JSON.' };
        }

        const candidates = Array.isArray(parsed)
            ? parsed
            : (parsed && typeof parsed === 'object' && Array.isArray(parsed.rules) ? parsed.rules : null);

        if (!candidates) {
            // Legacy flat map export
            if (parsed && typeof parsed === 'object') {
                const legacy = rulesFromLegacyMap(parsed);
                if (legacy.length === 0) {
                    return { ok: false, error: 'No pronunciation rules found in import.' };
                }
                return finalizeImport(legacy);
            }
            return { ok: false, error: 'Import must include a rules array.' };
        }

        return finalizeImport(candidates);
    }

    function finalizeImport(candidates) {
        const out = [];
        const seen = new Set();
        const ids = new Set();
        for (const entry of candidates) {
            if (out.length >= MAX_RULES) {
                return { ok: false, error: `Import exceeds the ${MAX_RULES}-rule limit.` };
            }
            const result = validateRule(entry);
            if (!result.ok) {
                return { ok: false, error: result.error };
            }
            const key = sameTextKey(result.rule);
            if (seen.has(key)) {
                return {
                    ok: false,
                    error: `Duplicate/conflict for match "${result.rule.match}".`,
                };
            }
            seen.add(key);
            // Edit, toggle and delete address rules by id, so ids must be unique.
            if (ids.has(result.rule.id)) result.rule.id = newRuleId();
            ids.add(result.rule.id);
            out.push(result.rule);
        }
        if (out.length === 0) {
            return { ok: false, error: 'No pronunciation rules found in import.' };
        }
        return { ok: true, rules: out };
    }

    /**
     * Honest backend notes for the popup Test / disclosure row.
     * ONNX stays dictionary-gated; never claim arbitrary replacements work.
     */
    function backendSupportNote(backend) {
        if (backend === 'onnx') {
            return 'ONNX: use words that the optional CMUdict download can pronounce. Other words are ' +
                'spelled letter by letter. Unsupported text fails closed — there is no silent FastAPI fallback.';
        }
        if (backend === 'mediapipe') {
            return 'MediaPipe: free-text replacements are spoken on-device. ' +
                'Optional FastAPI phoneme markup like [word](/ipa/) is not a MediaPipe feature.';
        }
        return 'Kokoro server (FastAPI): free-text replacements and optional [word](/phonemes/) markup ' +
            'are sent only to your configured endpoint. Local backends never receive this text.';
    }

    /** Filter rules by a case-insensitive substring of match or replacement. */
    function filterRules(rules, query) {
        const list = Array.isArray(rules) ? rules : [];
        const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
        if (!q) return list.slice();
        return list.filter((r) =>
            r.match.toLowerCase().includes(q) || r.replacement.toLowerCase().includes(q));
    }

    const api = Object.freeze({
        SCHEMA_VERSION,
        TOO_LARGE_MESSAGE,
        MAX_RULES,
        MAX_MATCH_LEN,
        MAX_REPLACEMENT_LEN,
        MAX_IMPORT_CHARS,
        validateRule,
        normalizeStored,
        serializeForStorage,
        fitsSyncStorage,
        upsertRule,
        removeRule,
        applyRules,
        protectMatches,
        buildTestSample,
        exportJson,
        importJson,
        backendSupportNote,
        filterRules,
    });

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    globalThis.KokoroPronunciationDictionary = api;
})();
