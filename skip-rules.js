// Opt-in rules for text that is shown but not read aloud (#203).
// Unclear cases are read: a rule only matches what it can recognize for certain.

export const SKIP_RULES = Object.freeze([
    'code', 'links', 'citations', 'references', 'navigation',
]);

/** Which rule leaves out a block that an extractor has marked with a role. */
const RULE_FOR_ROLE = Object.freeze({
    code: 'code',
    footnote: 'citations',
    references: 'references',
    navigation: 'navigation',
});

const ROLE_FOR_SEMANTICS = Object.freeze({
    footnote: 'footnote', footnotes: 'footnote', rearnote: 'footnote', rearnotes: 'footnote',
    endnote: 'footnote', endnotes: 'footnote',
    'doc-footnote': 'footnote', 'doc-endnote': 'footnote', 'doc-endnotes': 'footnote',
    bibliography: 'references', 'doc-bibliography': 'references',
    navigation: 'navigation', 'doc-toc': 'navigation', 'doc-pagelist': 'navigation',
    toc: 'navigation', 'page-list': 'navigation', landmarks: 'navigation',
    pagebreak: 'navigation', 'doc-pagebreak': 'navigation',
});

const WEB_ADDRESS = /^<?(?:https?:\/\/|www\.)[^\s<>]+>?[,;]*$/i;
const REFERENCES_HEADING =
    /^(?:(?:\d+|[IVX]+)[.)]?\s+)?(?:references|bibliography|works cited|literature cited|reference list|list of references)\s*:?$/i;
const FOOTNOTES_HEADING = /^(?:footnotes|endnotes)\s*:?$/i;

const BRACKETED = /\[\d{1,3}(?:\s*[,;–-]\s*\d{1,3})*\]/g;
/** After these words, the bracket is part of the sentence, or not a citation. */
const NEEDS_BRACKET = new RegExp('\\b(?:' + [
    'in', 'by', 'from', 'of', 'to', 'with', 'see', 'and', 'or', 'than', 'as', 'at', 'on', 'over',
    'is', 'are', 'was', 'equals', 'between', 'within', 'per', 'for', 'like', 'both',
    'range', 'ranges', 'interval', 'domain', 'set', 'array', 'list', 'vector', 'tuple', 'index',
    'values', 'pages?', 'refs?\\.?', 'references?', 'items?', 'steps?', 'options?',
    'paragraphs?', 'paras?\\.?', 'sections?', 'articles?', 'rules?', 'clauses?', 'equations?',
    'eqs?\\.?', 'figures?', 'figs?\\.?', 'tables?', 'chapters?', 'notes?', 'questions?',
].join('|') + ')\\s*$', 'i');

/** "20 [10, 30] mg" or "5% [2–4]" is a range; "in 2019 [3, 4]" has a year before it. */
const TWO_NUMBERS = /^\[\d+\s*[,;–-]\s*\d+\]$/;
const AFTER_AMOUNT = /\d\s?(?:%|\p{L}{1,3})?\s*$/u;
const AFTER_YEAR = /(?<![\d.,])(?:1[5-9]|20)\d\d\s*$/;

const NAME = String.raw`\p{Lu}[\p{L}'’-]+(?: \p{Lu}[\p{L}'’-]+)?`;
const YEAR = String.raw`(?:1[5-9]|20)\d\d[a-z]?`;
const PAGES = String.raw`(?:, (?:pp?\. ?)?\d+(?:[–-]\d+)?)?`;
const authorYear = (authors) => String.raw`${authors},? ${YEAR}(?:, ${YEAR})*${PAGES}`;
const joinedNames = (joiner) => String.raw`${NAME}(?:, ${NAME})*,? ${joiner} ${NAME}`;
/** "et al." or "&". Names joined by "and" could also be a country or a title. */
const CLEAR_SOURCE = authorYear(String.raw`(?:${joinedNames('&')}|${NAME},? et al\.?)`);
const ANY_SOURCE = String.raw`(?:${CLEAR_SOURCE}|${authorYear(joinedNames('and'))}|${authorYear(NAME)})`;
const LEAD_IN = String.raw`(?:(?:see|see also|e\.g\.,?|cf\.) )?`;
const CLEAR_CITATION = new RegExp(
    String.raw`\(${LEAD_IN}(?:${ANY_SOURCE}; )*${CLEAR_SOURCE}(?:; ${ANY_SOURCE})*\)`, 'gu');
/** "(Smith, 2020)" could also be "(London, 1999)". */
const LIKELY_CITATION = new RegExp(String.raw`\(${LEAD_IN}${ANY_SOURCE}(?:; ${ANY_SOURCE})*\)`, 'gu');
const MONTH_OR_SEASON = new RegExp(String.raw`^\((?:January|February|March|April|May|June|July|` +
    'August|September|October|November|December|Spring|Summer|Autumn|Fall|Winter)' +
    String.raw`,? \d{4}\)$`);

export function normalizeSkipRules(stored) {
    return Object.fromEntries(SKIP_RULES.map((rule) => [rule, stored?.[rule] === true]));
}

/** The role that an element, or one around it, declares in HTML or EPUB. */
export function skipRoleForElement(element) {
    for (let node = element; node?.nodeType === 1; node = node.parentElement) {
        const name = node.localName.toLowerCase();
        if (name === 'nav') return 'navigation';
        if (name === 'pre') return 'code';
        const semantics = (node.getAttribute('epub:type') || '') + ' ' + (node.getAttribute('role') || '');
        for (const token of semantics.toLowerCase().split(/\s+/)) {
            if (Object.hasOwn(ROLE_FOR_SEMANTICS, token)) return ROLE_FOR_SEMANTICS[token];
        }
    }
    return null;
}

function headingLevel(block) {
    return /^h[1-6]$/.test(block.type) ? Number(block.type[1]) : 0;
}

/** Text that is nothing but web addresses. */
export function isOnlyLinks(text) {
    return text.split(/\s+/).every((word) => WEB_ADDRESS.test(word));
}

function sectionRule(heading) {
    if (REFERENCES_HEADING.test(heading)) return 'references';
    return FOOTNOTES_HEADING.test(heading) ? 'citations' : null;
}

/**
 * Speech blocks that the rules leave out, by index. A single block and text that
 * was selected on a page are always read: they were chosen on purpose.
 * @returns {{ skipped: Map<number, string>, hasReferences: boolean }}
 */
export function findSkippedBlocks(blocks, rules) {
    const skipped = new Map();
    let section = null; // { level, rule } of a reference or footnote section
    let hasReferences = false;
    blocks.forEach((block, index) => {
        const level = headingLevel(block);
        if (!level && block.type !== 'text' && block.type !== 'list-item') return;
        const text = (block.content || '').trim();
        if (level && (!section || level <= section.level)) {
            const rule = sectionRule(text);
            section = rule ? { level, rule } : null;
        }
        const rule = RULE_FOR_ROLE[block.role] || section?.rule ||
            (isOnlyLinks(text) ? 'links' : null);
        if (rule === 'references') hasReferences = true;
        if (rule && rules[rule] && blocks.length > 1 && !block.isSelected) skipped.set(index, rule);
    });
    return { skipped, hasReferences };
}

/** A superscript link to a note. Its text looks like part of the word before it. */
export function isNoteMark(element) {
    if (!element.matches('a, sup, [role]')) return false;
    const text = element.textContent.trim();
    if (!/^[[(]?(?:\d{1,3}|[a-z]|[*†‡§]+)[\])]?$/.test(text)) return false;
    if (element.getAttribute('role') === 'doc-noteref') return true;
    // Without a link, a superscript number can be an exponent.
    const link = element.matches('a') ? element : element.querySelector('a');
    const raised = element.matches('sup') || element.querySelector('sup') ||
        element.closest('sup');
    return Boolean(raised && link?.getAttribute('href')?.includes('#'));
}

function noteMarkRanges(body) {
    const ranges = [];
    let offset = 0;
    const visit = (node) => {
        if (node.nodeType === 3) {
            offset += node.textContent.length;
        } else if (node.nodeType === 1 && isNoteMark(node)) {
            ranges.push([offset, offset + node.textContent.length]);
            offset += node.textContent.length;
        } else {
            node.childNodes.forEach(visit);
        }
    };
    body.childNodes.forEach(visit);
    return ranges;
}

function isBracketedCitation(bracket, before, after) {
    // Attached to a longer word or punctuation, or after a space.
    if (!/(?:\p{L}{3}|[.,;:!?)\]”"’']|\s)$/u.test(before) || NEEDS_BRACKET.test(before)) return false;
    if (/^(?:\s*(?:=|\[(?!\d)|\()|[\p{L}\p{N}_])/u.test(after)) return false;
    return !(TWO_NUMBERS.test(bracket) && AFTER_AMOUNT.test(before) && !AFTER_YEAR.test(before));
}

function bracketedRanges(text) {
    const ranges = [];
    let keptEnd = null;
    for (const match of text.matchAll(BRACKETED)) {
        const end = match.index + match[0].length;
        const before = text.slice(Math.max(0, match.index - 40), match.index);
        // What follows a bracket that is read belongs to it: "M[1][2]", "rules [4], [5]".
        const followsKept = keptEnd !== null && /^[\s,;–-]*$/.test(text.slice(keptEnd, match.index));
        if (followsKept || !isBracketedCitation(match[0], before, text.slice(end))) keptEnd = end;
        else ranges.push([match.index, end]);
    }
    return ranges;
}

function authorYearRanges(text, hasReferences) {
    const pattern = hasReferences ? LIKELY_CITATION : CLEAR_CITATION;
    return [...text.matchAll(pattern)].filter((match) => !MONTH_OR_SEASON.test(match[0]))
        .map((match) => [match.index, match.index + match[0].length]);
}

/**
 * Replace citations with as many spaces, so that every other character keeps
 * its place in the source text.
 * @returns {{ text: string, count: number }}
 */
export function blankCitations(text, body, { hasReferences = false } = {}) {
    const start = text.length - text.trimStart().length;
    const ranges = [
        ...noteMarkRanges(body), ...bracketedRanges(text), ...authorYearRanges(text, hasReferences),
    ].filter(([from]) => from > start); // One at the start is a label.
    let result = text;
    for (const [from, to] of ranges) {
        result = result.slice(0, from) + ' '.repeat(to - from) + result.slice(to);
    }
    return { text: result, count: ranges.length };
}

/** Close the gaps that blanked citations leave in a sentence. */
export function closeCitationGaps(text) {
    return text.replace(/\s{2,}/g, ' ').replace(/ (?=[.,;:!?)])/g, '');
}
