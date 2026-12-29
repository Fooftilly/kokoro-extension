// Plain-document parsing for the reader. This module never executes file HTML,
// loads external resources or creates unsanitized markup for the speech player.
import { isNoteMark, skipRoleForElement } from './skip-rules.js';

export const MAX_TEXT_DOCUMENT_BYTES = 4 * 1024 * 1024;

const extensions = new Map([
    ['epub', 'epub'],
    ['docx', 'docx'],
    ['pdf', 'pdf'],
    ['txt', 'text'],
    ['text', 'text'],
    ['md', 'markdown'],
    ['markdown', 'markdown'],
    ['html', 'html'],
    ['htm', 'html'],
    ['xhtml', 'html'],
]);

export function detectDocumentFormat(file) {
    const extension = String(file?.name || '').toLowerCase().match(/\.([^.]+)$/)?.[1];
    if (extensions.has(extension)) return extensions.get(extension);
    const mime = String(file?.type || '').toLowerCase().split(';')[0].trim();
    if (mime === 'application/epub+zip') return 'epub';
    if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
    if (mime === 'application/pdf') return 'pdf';
    if (mime === 'text/plain') return 'text';
    if (mime === 'text/markdown') return 'markdown';
    if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
    throw new Error(
        'Unsupported format. Choose EPUB, DOCX, PDF, TXT, Markdown, or HTML.');
}

export function decodeTextDocument(buffer) {
    // FileReader buffers can cross extension/iframe realms; instanceof
    // ArrayBuffer compares constructors and rejects otherwise valid bytes.
    if (Object.prototype.toString.call(buffer) !== '[object ArrayBuffer]') {
        throw new Error('The selected document has no readable binary data');
    }
    if (buffer.byteLength > MAX_TEXT_DOCUMENT_BYTES) {
        throw new Error('Text documents larger than 4 MiB are not supported');
    }
    const bytes = new Uint8Array(buffer);
    let encoding = 'utf-8';
    let offset = 0;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        offset = 3;
    } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        encoding = 'utf-16le';
        offset = 2;
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        encoding = 'utf-16be';
        offset = 2;
    }

    let text;
    try {
        text = new window.TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(offset));
    } catch {
        throw new Error('Cannot decode document: use UTF-8 or BOM-marked UTF-16 text');
    }
    if (text.endsWith('\x1a')) text = text.slice(0, -1);
    // Strict UTF-8 does not by itself reject binary files composed of ASCII
    // bytes. Control/null characters are a strong indicator of non-text input.
    for (const character of text) {
        const code = character.charCodeAt(0);
        if (code < 32 && !(code >= 9 && code <= 13)) {
            throw new Error('Document contains binary or unsupported control characters');
        }
    }
    if (!text.trim()) throw new Error('The document contains no readable text');
    return text;
}

function escaped(text) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function collapseSpaces(text) {
    return text.replace(/\s+/g, ' ').trim();
}

function block(type, text, html = escaped(text)) {
    const content = collapseSpaces(text);
    return content ? { type, content, html: collapseSpaces(html), ids: [] } : null;
}

function normalizeTextLineBreaks(text) {
    return text.replace(/\r\n?/g, '\n')
        .replaceAll('\v', '\n\n').replaceAll('\f', '\n\n');
}

function plainTextBlocks(text) {
    return normalizeTextLineBreaks(text).split(/\n\s*\n+/)
        .map(paragraph => block('text', paragraph))
        .filter(Boolean);
}

/** Text wrapped at a fixed width has no longer lines than this. */
const MAX_WRAPPED_LINE = 120;

/** Make every line a paragraph, except where an unfinished long line was wrapped. */
function separateLines(passage) {
    return passage.split('\n').map(line => line.trim()).reduce((joined, line, index, lines) => {
        const previous = lines[index - 1];
        const wrapped = previous.length >= 40 && previous.length <= MAX_WRAPPED_LINE &&
            !/[.!?:;…。！？]["'”’»)\]」』]*$/.test(previous);
        return joined + (wrapped ? '\n' : '\n\n') + line;
    });
}

/**
 * Lines are paragraphs in a file without blank lines, and in any passage with
 * a line too long for wrapped text.
 */
function separateSingleLineParagraphs(text) {
    const hasBlankLine = text.trim().split(/\r\n?|\n/).some(line => !line.trim());
    return normalizeTextLineBreaks(text).split(/\n\s*\n+/).map(passage => (
        !hasBlankLine || passage.split('\n').some(line => line.trim().length > MAX_WRAPPED_LINE)
            ? separateLines(passage) : passage)).join('\n\n');
}

const COMMENT_END = /--!?>/;
const THEMATIC_BREAK = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
// Prose such as "[Note]: read this first" is not a definition.
const REFERENCE_DEFINITION =
    /^\[(?!\^)[^\]]+\]:\s*\S+(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/;

/** Text of a list item, or null. */
function markdownListItem(line, afterParagraph) {
    const [, number, text] = /^(?:[-*+]|(\d+)[.)])\s(.*)$/.exec(line) || [];
    if (text === undefined) return null;
    // As in CommonMark, a wrapped line starting "1986. " is not a list item.
    return number && afterParagraph && Number(number) !== 1 ? null : text;
}

/** The marks around metadata at the top of a file, and what its first line looks like. */
const METADATA = [
    { start: '---', end: /^(?:---|\.\.\.)\s*$/, key: /^["']?[\p{L}\p{N}_][^:]*:(?:\s|$)/u,
        // "Chapter 1: The Beginning" between two rules is a heading.
        first: /^["'\p{Ll}_]|^\S+:.*\n\s*\S/u,
        // A list, a comment, an indented line, or the end of a list in brackets.
        more: /^(?:[\s#\]}]|-\s|$)/ },
    // "+++" has no meaning in Markdown, and a text over several lines can have any line.
    { start: '+++', end: /^\+\+\+\s*$/, key: /^["']?[\p{L}\p{N}_][^=]*=|^\[/u, first: /^/, more: /^/ },
];

/** Number of lines that metadata (YAML or TOML) takes at the start of a Markdown file. */
function metadataLines(lines) {
    const format = METADATA.find(({ start }) => lines[0].trimEnd() === start);
    if (!format) return 0;
    const end = lines.findIndex((line, index) => index > 0 && format.end.test(line));
    const content = lines.slice(1, end).filter(line => !line.startsWith('#'));
    // A rule that is followed by ordinary text is not metadata.
    const isMetadata = end > 0 && format.key.test(content[0] || '') &&
        format.first.test(content.join('\n')) &&
        content.every(line => format.key.test(line) || format.more.test(line));
    return isMetadata ? end + 1 : 0;
}

function markdownBlocks(text) {
    const blocks = [];
    let paragraph = [];
    let paragraphKind = 'text'; // or 'quote' / 'list' / 'code'
    let fence = ''; // the marker that opened the current code fence
    let inList = false; // indented lines belong to an item, so they are not code
    const flush = (type = 'text') => {
        if (!paragraph.length) return;
        const joined = paragraph.join(' ');
        const entry = block(type, fence || paragraphKind === 'code'
            ? joined : cleanMarkdownInline(joined));
        if (entry && (fence || paragraphKind === 'code')) entry.role = 'code';
        if (entry) blocks.push(entry);
        paragraph = [];
    };
    const lines = normalizeTextLineBreaks(text).split('\n');
    lines.splice(0, metadataLines(lines));
    let commentsEnd = true; // false once a comment has no end in the rest of the file

    // Each of these returns whether it has dealt with the line.
    function readCode(rawLine, line) {
        if (fence) {
            // Only a bare run of the same character, at least as long, closes it.
            if (line.startsWith(fence) && !line.replaceAll(fence[0], '')) {
                flush();
                fence = '';
            } else {
                paragraph.push(line);
            }
            return true;
        }
        const inCode = paragraph.length > 0 && paragraphKind === 'code';
        if (/^(?: {4}| {0,3}\t)/.test(rawLine) && (inCode || (!paragraph.length && !inList))) {
            paragraphKind = 'code';
            paragraph.push(line);
            return true;
        }
        if (inCode) flush();
        const opening = /^(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
        if (!opening) return false;
        flush();
        fence = opening[1] || opening[2];
        return true;
    }

    /** Skip a comment over several lines, which may contain blank ones. */
    function skipComment(line, index) {
        if (!commentsEnd || !line.startsWith('<!--') || COMMENT_END.test(line.slice(4))) return false;
        let last = index + 1;
        while (last < lines.length && !COMMENT_END.test(lines[last])) last++;
        commentsEnd = last < lines.length;
        if (!commentsEnd) return false;
        flush();
        const end = COMMENT_END.exec(lines[last]);
        lines.fill('', index, last);
        lines[last] = lines[last].slice(end.index + end[0].length).trim();
        return true;
    }

    function readHeadingOrBreak(line) {
        const underline = /^(?:(=+)|-{2,})$/.exec(line);
        if (underline && paragraph.length && paragraphKind === 'text') {
            flush(underline[1] ? 'h1' : 'h2');
            return true;
        }
        const heading = /^(#{1,6})\s(.*)$/.exec(line);
        if (!heading && !THEMATIC_BREAK.test(line)) return false;
        flush();
        inList = false;
        if (heading) {
            paragraphKind = 'text';
            // Closing hashes need a space before them: "# Learn C#" keeps its own.
            paragraph.push(heading[2].replace(/\s#+$/, ''));
            flush('h' + heading[1].length);
        }
        return true;
    }

    function readText(rawLine, line) {
        // A ">" can also end a tag that was opened on an earlier line.
        const quote = !(line.startsWith('>') && endsInsideTag(paragraph)) &&
            /^>\s?(.*)$/.exec(line);
        const content = quote ? quote[1].trim() : line;
        const item = markdownListItem(content, paragraph.length && paragraphKind !== 'list');
        if (item !== null) {
            flush();
            paragraphKind = 'list';
            inList = true;
            paragraph.push(item);
            return;
        }
        if (!paragraph.length) {
            if (REFERENCE_DEFINITION.test(content)) return;
            paragraphKind = quote ? 'quote' : 'text';
            if (!/^\s/.test(rawLine)) inList = false;
        }
        paragraph.push(content);
    }

    // Keep the text of code as text; never execute Markdown HTML.
    lines.forEach((_, index) => {
        const rawLine = lines[index]; // skipComment changes later lines
        const line = rawLine.trim();
        if (!line) flush();
        else if (!readCode(rawLine, line) && !skipComment(line, index) &&
            !readHeadingOrBreak(line)) readText(rawLine, line);
    });
    flush();
    return blocks;
}

const INLINE_HTML_TAGS = new Set(['a', 'abbr', 'b', 'cite', 'code', 'del', 'em', 'font', 'i',
    'ins', 'kbd', 'mark', 'q', 's', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'u', 'var',
    'bdo', 'dfn', 'rp', 'rt', 'ruby', 'samp', 'time', 'tt', 'wbr']);
const BLOCK_HTML_TAGS = new Set(['article', 'aside', 'blockquote', 'br', 'center', 'dd', 'details',
    'div', 'dl', 'dt', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'header', 'hr', 'iframe', 'img', 'li', 'main', 'nav', 'ol', 'p', 'picture', 'pre', 'section',
    'source', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul', 'video']);

// A quoted attribute may contain ">". The limit keeps malformed text fast.
const OPEN_TAG = /<\/?([a-z][a-z0-9]*)(?:[\s/](?:[^<>"']|"[^"]*"|'[^']*'){0,1000})?/.source;
const HTML_TAG = new RegExp(OPEN_TAG + '>', 'gi');
const UNFINISHED_TAG = new RegExp('^' + OPEN_TAG + '$', 'i');

/** Whether the last lines of a paragraph open an HTML tag without closing it. */
function endsInsideTag(paragraph) {
    const text = paragraph.slice(-50).join(' ');
    const name = UNFINISHED_TAG.exec(text.slice(text.lastIndexOf('<')))?.[1].toLowerCase();
    return INLINE_HTML_TAGS.has(name) || BLOCK_HTML_TAGS.has(name);
}

/** Drop HTML tags but keep placeholders such as <name>. */
function stripHtmlTags(text) {
    return text.replace(HTML_TAG, (match, name) => {
        const tag = name.toLowerCase();
        if (INLINE_HTML_TAGS.has(tag)) return '';
        return BLOCK_HTML_TAGS.has(tag) ? ' ' : match;
    });
}

/**
 * Drop HTML tags and comments outside code spans, where keepEscapes() first
 * sets backslash escapes aside. The result is still escaped.
 */
function stripMarkdownHtml(text, keepEscapes) {
    let result = '';
    let position = 0;
    const unclosed = new Set(); // not searched for again, to keep long text fast
    for (const { 0: opening, index } of text.matchAll(/`+|<!--/g)) {
        // Skip what is inside the previous span or comment.
        if (index < position || unclosed.has(opening)) continue;
        const isComment = opening === '<!--';
        const end = closingEnd(text, opening, index + opening.length);
        if (end === -1) {
            unclosed.add(opening);
            continue;
        }
        result += stripHtmlTags(keepEscapes(text.slice(position, index))) +
            (isComment ? ' ' : text.slice(index, end));
        position = end;
    }
    return result + stripHtmlTags(keepEscapes(text.slice(position)));
}

/** A code span ends only at a run of equally many backticks. */
function closingEnd(text, opening, from) {
    for (const { 0: run, index } of text.slice(from).matchAll(/`+|--!?>/g)) {
        if (run === opening || (opening === '<!--' && run.startsWith('-'))) return from + index + run.length;
    }
    return -1;
}

/** In Markdown, "\*", "\_" or "\<" is the character itself and never markup. */
const ESCAPED_PUNCTUATION = /\\([!-/:-@[-`{-~])/g;
const PRIVATE_USE = /[\uE000-\uF8FF]/;

function cleanMarkdownInline(text) {
    // Each escaped character waits in a private-use character of its own while
    // the markup is taken out, unless the text already has such characters.
    const escapes = [];
    const canKeep = !PRIVATE_USE.test(text);
    const keepEscapes = (part) => (!canKeep ? part : part.replace(ESCAPED_PUNCTUATION, (match, char) =>
        (escapes.length > 0x18FF ? match : String.fromCharCode(0xE000 + escapes.push(char) - 1))));
    return stripMarkdownHtml(text, keepEscapes)
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/(\*\*|__|~~|`)/g, '')
        .replace(/(?<!\w)[*_](?=\w)|(?<=\w)[*_](?!\w)/g, '')
        .replace(/[\uE000-\uF8FF]/g, (char) => escapes[char.charCodeAt(0) - 0xE000] ?? char);
}

function htmlBlocks(text) {
    // DOMParser.parseFromString('text/html') may fetch iframe/image resources
    // despite script execution being disabled. A detached template parses HTML
    // into inert content that cannot initiate embedded resource downloads.
    const template = document.createElement('template');
    template.innerHTML = text;
    const results = [];
    const ignored = new Set([
        'script', 'style', 'noscript', 'template', 'svg', 'iframe',
        'object', 'embed', 'head', 'canvas', 'link', 'meta',
    ]);
    const meaningful = new Set(['p', 'li', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
    const inlineMedia = new Set(['img', 'picture', 'source', 'video']);

    // Never use raw textContent on a recognized paragraph: its descendants
    // can contain scripts/styles, and <br>/nested paragraphs need separators.
    // asHtml: escaped, and with note marks still recognizable to skip rules.
    function safeText(node, asHtml = false) {
        if (node.nodeType === 3) return asHtml ? escaped(node.textContent) : node.textContent;
        if (node.nodeType !== 1) return '';
        const name = node.tagName.toLowerCase();
        if (ignored.has(name) || name === 'br' || name === 'hr') return ' ';
        const content = Array.from(node.childNodes, (child) => safeText(child, asHtml)).join('');
        if (asHtml && isNoteMark(node)) return `<sup role="doc-noteref">${content}</sup>`;
        // Words in two blocks, such as a <dt> and its <dd>, are never one word.
        // Images and media sit inside a line: "Hello<img>!" stays "Hello!".
        return BLOCK_HTML_TAGS.has(name) && !inlineMedia.has(name) ? ' ' + content + ' ' : content;
    }

    const containers = new Set([
        'div', 'section', 'article', 'main', 'header', 'footer', 'nav', 'aside',
        'ul', 'ol', 'dl', 'details', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
    ]);

    function visitChildren(container) {
        // Inline descendants belong to the same sentence: splitting a
        // <div>Read<em>er</em>.</div> at every text node loses "er" and ".".
        let inlineText = '';
        let inlineHtml = '';
        const addInline = (node) => {
            inlineText += safeText(node);
            inlineHtml += safeText(node, true);
        };
        const add = (entry, element) => {
            if (!entry) return;
            const role = skipRoleForElement(element);
            results.push(role ? { ...entry, role } : entry);
        };
        const flush = () => {
            add(block('text', inlineText, inlineHtml), container);
            inlineText = '';
            inlineHtml = '';
        };
        for (const node of container.childNodes) {
            if (node.nodeType === 3) {
                addInline(node);
                continue;
            }
            if (node.nodeType !== 1) continue;
            const name = node.tagName.toLowerCase();
            if (name === 'hr') {
                flush();
            } else if (!/^(?:pre|h[1-6])$/.test(name) && !ignored.has(name) && node.querySelector('pre')) {
                // Code is a block of its own, so that it can be skipped (#405).
                flush();
                visitChildren(node);
            } else if (meaningful.has(name)) {
                flush();
                add(block(/^h[1-6]$/.test(name) ? name : 'text',
                    safeText(node), safeText(node, true)), node);
            } else if (containers.has(name)) {
                flush();
                visitChildren(node);
            } else {
                // Inline HTML (em/strong/span/a/etc.) stays with its neighbors.
                addInline(node);
            }
        }
        flush();
    }

    visitChildren(template.content);
    return results;
}

export function parseTextDocument(format, text) {
    let blocks;
    if (format === 'text') blocks = plainTextBlocks(separateSingleLineParagraphs(text));
    else if (format === 'markdown') blocks = markdownBlocks(text);
    else if (format === 'html') blocks = htmlBlocks(text);
    else throw new Error('Unsupported text document format');
    if (!blocks.length) throw new Error('The document contains no readable paragraphs');
    return blocks;
}
