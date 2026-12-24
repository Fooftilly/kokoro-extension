/**
 * Local text-based PDF extraction for the packaged reader (#198).
 * Uses extension-bundled PDF.js only — no remote scripts, uploads, or OCR.
 */

export const MAX_PDF_DOCUMENT_BYTES = 32 * 1024 * 1024;
export const MAX_PDF_PAGES = 200;
export const MAX_PDF_PAGE_TEXT_CHARS = 100_000;
export const MAX_PDF_DOCUMENT_TEXT_CHARS = 2_000_000;
export const MAX_PDF_PAGE_TEXT_ITEMS = 20_000;

const PDF_PAGE_HREF_PREFIX = 'pdf:page:';

function escapeSpeechText(text) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function speechBlock(type, text) {
    const content = String(text || '').replace(/\s+/g, ' ').trim();
    return content
        ? { type, content, html: escapeSpeechText(content), ids: [] }
        : null;
}

function throwIfCancelled(isCurrent) {
    if (typeof isCurrent === 'function' && !isCurrent()) {
        throw new DOMException('PDF work cancelled', 'AbortError');
    }
}

/** Stable chapter href for page N (1-based). */
export function pdfPageHref(pageNumber) {
    const n = Number(pageNumber);
    if (!Number.isInteger(n) || n < 1) {
        throw new Error('PDF page number must be a positive integer');
    }
    return PDF_PAGE_HREF_PREFIX + n;
}

export function parsePdfPageHref(href) {
    const match = /^pdf:page:(\d+)$/.exec(String(href || ''));
    if (!match) return null;
    const pageNumber = Number(match[1]);
    return Number.isInteger(pageNumber) && pageNumber >= 1 ? pageNumber : null;
}

export function buildPdfPageToc(pageCount, title = 'PDF') {
    const count = Number(pageCount);
    if (!Number.isInteger(count) || count < 1) {
        throw new Error('PDF contains no pages');
    }
    if (count > MAX_PDF_PAGES) {
        throw new Error(
            'PDF has too many pages (maximum ' + MAX_PDF_PAGES + ')');
    }
    const labelBase = String(title || 'PDF').trim() || 'PDF';
    return Array.from({ length: count }, (_, index) => {
        const pageNumber = index + 1;
        return {
            href: pdfPageHref(pageNumber),
            label: labelBase + ' · page ' + pageNumber,
        };
    });
}

export function mapPdfJsOpenError(error) {
    if (error?.name === 'AbortError') return error;
    const name = String(error?.name || '');
    const message = String(error?.message || error || '');
    if (name === 'PasswordException' || /password/i.test(message)) {
        return new Error(
            'This PDF is password-protected. Remove the password and try again.');
    }
    if (name === 'InvalidPDFException' || /invalid\s*pdf/i.test(message)) {
        return new Error('This file is not a valid PDF or the file is corrupt.');
    }
    if (name === 'MissingPDFException') {
        return new Error('This file is not a valid PDF or the file is corrupt.');
    }
    if (name === 'UnexpectedResponseException') {
        return new Error('Unable to open this PDF.');
    }
    return error instanceof Error ? error : new Error(message || 'Unable to open this PDF.');
}

/**
 * PDF.js ReadableStream.cancel requires `reason instanceof Error` before it
 * notifies the worker (message_handler StreamKind.CANCEL). Prefer a plain
 * Error: DOMException can fail the instanceof check across realms (and in
 * some Jest environments), which would leave the worker stream running.
 */
export function pdfStreamCancelReason(reason) {
    if (reason instanceof Error
        && !(typeof DOMException === 'function' && reason instanceof DOMException)) {
        return reason;
    }
    const message = reason instanceof Error
        ? (reason.message || reason.name || 'PDF text stream cancelled')
        : String(reason || 'PDF text stream cancelled');
    const error = new Error(message);
    if (reason instanceof Error && reason.name) error.name = reason.name;
    else error.name = 'AbortError';
    return error;
}

function cancelPdfStreamReader(reader, reason) {
    if (!reader || typeof reader.cancel !== 'function') return Promise.resolve();
    return Promise.resolve(reader.cancel(pdfStreamCancelReason(reason)))
        .catch(() => {});
}

export async function destroyPdfSession(session) {
    if (!session || session._destroyed) return;
    session._destroyed = true;
    const reader = session.streamReader;
    session.streamReader = null;
    // Kick stream cancel with a valid Error reason, but do not await the worker
    // acknowledgement — loadingTask.destroy() must still run promptly.
    if (reader) {
        void cancelPdfStreamReader(reader,
            Object.assign(new Error('PDF session destroyed'), { name: 'AbortError' }));
    }
    const task = session.loadingTask;
    const pdf = session.pdf;
    if (task && typeof task.destroy === 'function') {
        try { await task.destroy(); } catch { /* ignore */ }
        return;
    }
    if (pdf && typeof pdf.cleanup === 'function') {
        try { await pdf.cleanup(); } catch { /* ignore */ }
    }
}

function buildPdfDocumentParams(buffer, options = {}) {
    const documentParams = {
        data: new Uint8Array(buffer),
        // Local package only — never fetch fonts or cmaps from the network.
        disableFontFace: true,
        useSystemFonts: true,
        isEvalSupported: false,
        useWorkerFetch: false,
        verbosity: 0,
        ...options.documentParams,
    };
    // Packaged Adobe CMaps (binary .bcmap) so named predefined CMaps decode.
    if (typeof options.cMapUrl === 'string' && options.cMapUrl) {
        documentParams.cMapUrl = options.cMapUrl;
        documentParams.cMapPacked = options.cMapPacked !== false;
    }
    return documentParams;
}

/**
 * Create a cancellable PDF loading session immediately (before the worker
 * finishes). Callers must hold the returned handle and destroyPdfSession() it
 * on replacement / picker cancel — even while open() is still pending.
 */
export function createPdfLoadingSession(buffer, pdfjs, options = {}) {
    if (Object.prototype.toString.call(buffer) !== '[object ArrayBuffer]') {
        throw new Error('The selected PDF has no readable binary data');
    }
    if (buffer.byteLength > MAX_PDF_DOCUMENT_BYTES) {
        throw new Error(
            'PDF files larger than 32 MiB are not supported');
    }
    if (!pdfjs || typeof pdfjs.getDocument !== 'function') {
        throw new Error('Packaged PDF.js reader is unavailable');
    }

    const loadingTask = pdfjs.getDocument(buildPdfDocumentParams(buffer, options));
    const session = {
        loadingTask,
        pdf: null,
        streamReader: null,
        _destroyed: false,
        attachStreamReader(reader) {
            session.streamReader = reader || null;
        },
    };

    session.open = async function openPdfLoadingSession() {
        try {
            // PDF.js destroy() rejects with a plain Error("Loading aborted");
            // map that to AbortError only when we cancelled this session.
            const pdf = await loadingTask.promise.catch((error) => {
                if (session._destroyed) {
                    throw Object.assign(new Error('PDF work cancelled'), {
                        name: 'AbortError',
                    });
                }
                throw error;
            });
            if (session._destroyed) {
                throw Object.assign(new Error('PDF work cancelled'), {
                    name: 'AbortError',
                });
            }
            if (!Number.isInteger(pdf?.numPages) || pdf.numPages < 1) {
                await destroyPdfSession(session);
                throw new Error('PDF contains no pages');
            }
            if (pdf.numPages > MAX_PDF_PAGES) {
                await destroyPdfSession(session);
                throw new Error(
                    'PDF has too many pages (maximum ' + MAX_PDF_PAGES + ')');
            }
            session.pdf = pdf;
            return session;
        } catch (error) {
            if (!session._destroyed) await destroyPdfSession(session);
            throw mapPdfJsOpenError(error);
        }
    };

    return session;
}

/**
 * Open a local PDF with the injected PDF.js getDocument API.
 * Returns `{ pdf, loadingTask }` — always dispose with destroyPdfSession().
 * Prefer createPdfLoadingSession when the caller must cancel mid-open.
 */
export async function openPdfDocument(buffer, pdfjs, options = {}) {
    const session = createPdfLoadingSession(buffer, pdfjs, options);
    return session.open();
}
function rowFromTextItem(item) {
    const str = String(item?.str || '');
    if (!str.trim()) return null;
    const transform = Array.isArray(item.transform) ? item.transform : null;
    return {
        str,
        x: transform ? Number(transform[4]) || 0 : 0,
        y: transform ? Number(transform[5]) || 0 : 0,
        width: Number(item.width) || 0,
        // Vertical glyph scale: the font size in points for ordinary text.
        fontSize: transform
            ? Math.hypot(Number(transform[2]) || 0, Number(transform[3]) || 0) : 0,
    };
}

function collectPdfTextRows(textContent, limits = {}) {
    const maxChars = Number.isInteger(limits.maxChars)
        ? limits.maxChars : MAX_PDF_PAGE_TEXT_CHARS;
    const maxItems = Number.isInteger(limits.maxItems)
        ? limits.maxItems : MAX_PDF_PAGE_TEXT_ITEMS;
    const items = Array.isArray(textContent?.items) ? textContent.items : [];
    const rows = [];
    let chars = 0;
    for (const item of items) {
        const row = rowFromTextItem(item);
        if (!row) continue;
        chars += row.str.length;
        if (rows.length >= maxItems || chars > maxChars) {
            throw new Error(
                'This PDF page exceeds the safe text extraction limit ' +
                '(' + maxChars + ' characters).');
        }
        rows.push(row);
    }
    return rows;
}

function streamChunkItems(chunk) {
    if (Array.isArray(chunk?.items)) return chunk.items;
    if (Array.isArray(chunk)) return chunk;
    return chunk == null ? [] : [chunk];
}

function appendPdfTextRows(items, state, limits) {
    const maxChars = limits.maxChars;
    const maxItems = limits.maxItems;
    for (const item of items) {
        const row = rowFromTextItem(item);
        if (!row) continue;
        state.chars += row.str.length;
        if (state.rows.length >= maxItems || state.chars > maxChars) {
            throw new Error(
                'This PDF page exceeds the safe text extraction limit ' +
                '(' + maxChars + ' characters).');
        }
        state.rows.push(row);
    }
}

async function raceStreamRead(reader, isCurrent) {
    const readPromise = reader.read();
    if (typeof isCurrent !== 'function') return readPromise;
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setInterval(() => {
            if (settled || isCurrent()) return;
            settled = true;
            clearInterval(timer);
            const abortReason = Object.assign(
                new Error('PDF work cancelled'), { name: 'AbortError' });
            void cancelPdfStreamReader(reader, abortReason);
            reject(abortReason);
        }, 25);
        readPromise.then(
            (value) => {
                if (settled) return;
                settled = true;
                clearInterval(timer);
                resolve(value);
            },
            (error) => {
                if (settled) return;
                settled = true;
                clearInterval(timer);
                reject(error);
            },
        );
    });
}

async function collectRowsFromReadableStream(reader, limits) {
    const state = { rows: [], chars: 0 };
    if (typeof limits.attachStreamReader === 'function') {
        limits.attachStreamReader(reader);
    }
    try {
        while (true) {
            throwIfCancelled(limits.isCurrent);
            const { done, value } = await raceStreamRead(reader, limits.isCurrent);
            throwIfCancelled(limits.isCurrent);
            if (done) break;
            appendPdfTextRows(streamChunkItems(value), state, limits);
        }
    } catch (error) {
        // Prefer the original error as the cancel reason when it is an Error;
        // otherwise use AbortError so PDF.js accepts StreamKind.CANCEL.
        void cancelPdfStreamReader(reader, error instanceof Error
            ? error
            : Object.assign(new Error('PDF text stream cancelled'), {
                name: 'AbortError',
            }));
        throw error;
    } finally {
        if (typeof limits.attachStreamReader === 'function') {
            limits.attachStreamReader(null);
        }
    }
    return state.rows;
}

async function collectRowsFromAsyncIterable(stream, limits) {
    const state = { rows: [], chars: 0 };
    for await (const chunk of stream) {
        throwIfCancelled(limits.isCurrent);
        appendPdfTextRows(streamChunkItems(chunk), state, limits);
    }
    return state.rows;
}

async function collectRowsFromPageStream(page, limits = {}) {
    const streamLimits = {
        maxChars: Number.isInteger(limits.maxChars)
            ? limits.maxChars : MAX_PDF_PAGE_TEXT_CHARS,
        maxItems: Number.isInteger(limits.maxItems)
            ? limits.maxItems : MAX_PDF_PAGE_TEXT_ITEMS,
        isCurrent: limits.isCurrent,
        attachStreamReader: limits.attachStreamReader,
    };
    const stream = page.streamTextContent({ includeMarkedContent: false });
    // PDF.js may return a ReadableStream or an async iterable of chunks.
    if (typeof stream?.getReader === 'function') {
        return collectRowsFromReadableStream(stream.getReader(), streamLimits);
    }
    return collectRowsFromAsyncIterable(stream, streamLimits);
}

const PDF_PAGE_NUMBER = /^(?:[-–]\s*)?(?:page\s+)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?(?:\s*[-–])?$/i;

function blocksFromParagraphs(paragraphs) {
    const blocks = [];
    for (const paragraph of paragraphs) {
        const entry = speechBlock('text', paragraph);
        if (entry) blocks.push(entry);
    }
    return blocks;
}

/** Speech blocks of one page, in reading order. */
function pageBlocksFromRows(rows) {
    const blocks = blocksFromParagraphs(groupPdfParagraphs(orderPdfTextItems(rows)));
    // A page number stands alone at the top or bottom of the page.
    for (const edge of new Set([blocks[0], blocks.at(-1)])) {
        if (edge && PDF_PAGE_NUMBER.test(edge.content)) edge.role = 'navigation';
    }
    return blocks;
}

/**
 * Convert PDF.js text items into speech blocks with basic reading order:
 * top-to-bottom, left-to-right, with a coarse two-column split on body bands
 * when the partition accounts for every body item (no silent drops). Spanning
 * titles/footers and short centered headings are separate horizontal bands.
 */
export function blocksFromPdfTextContent(textContent, options = {}) {
    const rows = Array.isArray(textContent?.items)
        ? collectPdfTextRows(textContent, options)
        : (Array.isArray(textContent) ? textContent : []);
    return rows.length ? pageBlocksFromRows(rows) : [];
}

function byReadingOrder(a, b) {
    return (b.y - a.y) || (a.x - b.x);
}

/**
 * Group items into baseline-tolerant lines (<4pt), sort each line left-to-right,
 * then order lines top-to-bottom. Avoids exact-Y sorts that reverse slightly
 * offset same-line fragments (e.g. raised/subscript glyphs).
 * Single forward pass after descending-Y sort — O(n log n) overall, not O(n²).
 */
function sortPdfReadingOrder(rows) {
    if (!rows.length) return [];
    if (rows.length === 1) return [...rows];
    const ordered = [...rows].sort(byReadingOrder);
    const result = [];
    let i = 0;
    while (i < ordered.length) {
        const seedY = ordered[i].y;
        const band = [];
        while (i < ordered.length && Math.abs(ordered[i].y - seedY) < 4) {
            band.push(ordered[i]);
            i += 1;
        }
        band.sort((a, b) => a.x - b.x);
        result.push(...band);
    }
    return result;
}

function classifyPdfColumnRow(row, mid, gap) {
    const rightEdge = row.x + (Number(row.width) || 0);
    if (row.x < mid - gap && rightEdge > mid + gap) return 'span';
    if (row.x < mid - gap && rightEdge <= mid + gap) return 'left';
    if (row.x > mid + gap) return 'right';
    return 'mid';
}

/**
 * Infer column gutter from repeated body x starts and their occupied widths so
 * a one-off spanning title at x=0 cannot skew the midpoint, and wide left-column
 * lines are not classified as gutter-spanning. Full-width footers that share a
 * left-column x start are excluded from the occupied-width estimate.
 */
function estimateBodyColumnGutter(rows) {
    const clusters = new Map();
    for (const row of rows) {
        const key = Math.round(Number(row.x) / 5) * 5;
        const cur = clusters.get(key) || { x: key, count: 0 };
        cur.count += 1;
        clusters.set(key, cur);
    }
    const strong = [...clusters.values()]
        .filter((cluster) => cluster.count >= 2)
        .sort((a, b) => a.x - b.x);
    if (strong.length < 2) return null;
    const left = strong[0];
    const right = strong[strong.length - 1];
    const span = right.x - left.x;
    if (!(span > 120)) return null;
    // Ignore lines wider than most of the column start span — those are
    // spanning footers/titles, not column body text.
    const maxBodyWidth = span * 0.75;
    let leftMaxRight = -Infinity;
    for (const row of rows) {
        const key = Math.round(Number(row.x) / 5) * 5;
        if (key !== left.x) continue;
        const width = Number(row.width) || 0;
        if (width > maxBodyWidth) continue;
        leftMaxRight = Math.max(leftMaxRight, Number(row.x) + width);
    }
    if (!Number.isFinite(leftMaxRight)) leftMaxRight = left.x;
    const clearGap = right.x - leftMaxRight;
    if (!(clearGap >= 8)) return null;
    return {
        minX: left.x,
        maxX: right.x,
        mid: leftMaxRight + clearGap / 2,
        gap: Math.max(clearGap * 0.2, 4),
    };
}

/**
 * Forms / two-column tables place a left label beside a right value on the
 * same baseline. That is not independent flowing prose — keep row-major order.
 * Wide body runs (even when baselines align) are treated as prose columns.
 * Matching is a linear two-pointer pass after sorting both sides by Y.
 */
function isAlignedLabelValueTable(left, right) {
    if (left.length < 2 || left.length !== right.length) return false;
    const maxWidth = Math.max(
        ...left.concat(right).map((row) => Number(row.width) || 0));
    // Short cells look like label/value forms; wide runs are flowing prose.
    if (maxWidth >= 80) return false;
    const leftSorted = [...left].sort((a, b) => b.y - a.y);
    const rightSorted = [...right].sort((a, b) => b.y - a.y);
    let j = 0;
    for (const row of leftSorted) {
        while (j < rightSorted.length && rightSorted[j].y > row.y + 4) j += 1;
        if (j >= rightSorted.length || Math.abs(row.y - rightSorted[j].y) >= 4) {
            return false;
        }
        j += 1;
    }
    return j === rightSorted.length;
}

function tryColumnPartition(bodyRows, gutter) {
    if (bodyRows.length < 6 || !gutter) return null;
    const { mid, gap } = gutter;
    const left = [];
    const right = [];
    for (const row of bodyRows) {
        const kind = classifyPdfColumnRow(row, mid, gap);
        if (kind === 'left') left.push(row);
        else if (kind === 'right') right.push(row);
        else return null;
    }
    // Need enough flowing items per side; short label/value pairs stay
    // row-major even when x clusters look column-like.
    if (left.length < 3 || right.length < 3 ||
        left.length + right.length !== bodyRows.length) {
        return null;
    }
    if (isAlignedLabelValueTable(left, right)) return null;
    return sortPdfReadingOrder(left).concat(sortPdfReadingOrder(right));
}

function orderPdfTextItems(rows) {
    if (rows.length < 4) {
        return sortPdfReadingOrder(rows);
    }
    const gutter = estimateBodyColumnGutter(rows);
    if (!gutter) {
        return sortPdfReadingOrder(rows);
    }
    const { mid, gap, minX, maxX } = gutter;

    const bands = [];
    const body = [];
    for (const row of rows) {
        const kind = classifyPdfColumnRow(row, mid, gap);
        if (kind === 'left' || kind === 'right') {
            // Outliers far from repeated body x clusters are title/footer bands.
            if (row.x < minX - 20 || row.x > maxX + 20) bands.push(row);
            else body.push(row);
        } else {
            bands.push(row);
        }
    }

    const orderedBody = tryColumnPartition(body, gutter);
    if (!orderedBody) {
        return sortPdfReadingOrder(rows);
    }

    // Spanning / centered items that overlap the body vertically are ambiguous.
    const bodyMaxY = Math.max(...body.map((row) => row.y));
    const bodyMinY = Math.min(...body.map((row) => row.y));
    const above = [];
    const below = [];
    for (const row of bands) {
        if (row.y > bodyMaxY + 4) above.push(row);
        else if (row.y < bodyMinY - 4) below.push(row);
        else return sortPdfReadingOrder(rows);
    }
    return sortPdfReadingOrder(above)
        .concat(orderedBody)
        .concat(sortPdfReadingOrder(below));
}

/** Text ending in a space or any hyphen continues without an added space. */
const LINE_BREAKABLE_END = /[\s\u00ad\u2010\u2011-]$/;
const STARTS_LOWERCASE = /^\p{Ll}/u;
/** A lettered or Roman-numbered clause, such as "b)" or "iv.". */
const LIST_LABEL = /^(?:[a-z]|[ivx]{2,5})[.)]\s/;
/** Largest gap joined when a page does not show its own line pitch. */
const DEFAULT_LINE_JOIN_GAP = 16;
/** Largest line pitch relative to the font size: just above double spacing. */
const WIDEST_LINE_SPACING = 2.6;

/**
 * Decide whether two same-line PDF.js runs should be concatenated or spaced.
 * Contiguous fragments (font/style splits inside a word or number) sit within
 * a small horizontal gap; genuine word gaps are larger relative to glyph size.
 * Never treat a backwards horizontal jump as contiguous.
 */
function joinPdfSameLineFragments(prev, next, currentText) {
    if (LINE_BREAKABLE_END.test(currentText) || /^\s/.test(next.str)) {
        return currentText + next.str;
    }
    const prevRight = prev.x + (Number(prev.width) || 0);
    const gap = next.x - prevRight;
    const trimmed = String(prev.str || '').replace(/\s+/g, '');
    const avgChar = trimmed.length && Number(prev.width) > 0
        ? Number(prev.width) / trimmed.length
        : Math.max(Math.abs(prev.transform?.[0]) || 0, 4) * 0.5;
    const contiguousTol = Math.max(avgChar * 0.35, 1.25);
    if (gap < -contiguousTol) {
        return currentText + ' ' + next.str;
    }
    if (gap <= contiguousTol) {
        return currentText + next.str;
    }
    return currentText + ' ' + next.str;
}

/**
 * Group ordered runs into visual lines. A raised or lowered run, such as a
 * footnote marker, stays in its line, and the widest run gives the line its
 * baseline and font size.
 */
function groupPdfLines(orderedItems) {
    const lines = [];
    let line = null;
    let prev = null;
    for (const item of orderedItems) {
        const yGap = prev ? Math.abs(prev.y - item.y) : Infinity;
        const right = item.x + item.width;
        // A marker sits beside the text; a line under a large title overlaps it.
        const beside = () => line.runs.every((run) => (
            item.x >= run.x + run.width - 1 || right <= run.x + 1));
        if (yGap < 4 ||
            (yGap < Math.max(prev?.fontSize || 0, item.fontSize) * 0.6 && beside())) {
            line.text = yGap < 4 ? joinPdfSameLineFragments(prev, item, line.text)
                : joinPdfLines(line.text, item.str);
            line.runs.push(item);
            line.left = Math.min(line.left, item.x);
            line.right = Math.max(line.right, right);
            if (item.width > line.main.width) line.main = item;
        } else {
            line = { text: item.str, runs: [item], left: item.x, right, main: item };
            lines.push(line);
        }
        prev = item;
    }
    return lines.map(({ text, left, right, main }) => (
        { text, width: right - left, y: main.y, fontSize: main.fontSize }));
}

/** Value at a quartile (1 = lower, 3 = upper) of a non-empty list. */
function quartile(values, n) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) * n / 4)];
}

/**
 * Largest gap that still continues a paragraph, for each rounded font size.
 * Text set wider than the default limit gets one from its own line pitch, so
 * 1.5- and double-spaced text is not split per line. The pitch is the lower
 * quartile of plausible gaps, because paragraph gaps only ever raise it.
 */
function lineJoinGaps(lines) {
    const gapsBySize = new Map();
    for (let i = 1; i < lines.length; i++) {
        const { y, fontSize } = lines[i];
        const gap = lines[i - 1].y - y;
        const size = Math.round(fontSize);
        if (size !== Math.round(lines[i - 1].fontSize) ||
            gap < fontSize * 0.8 || gap > fontSize * WIDEST_LINE_SPACING) continue;
        if (gapsBySize.has(size)) gapsBySize.get(size).push(gap);
        else gapsBySize.set(size, [gap]);
    }
    const limits = new Map();
    for (const [size, gaps] of gapsBySize) {
        const pitch = quartile(gaps, 1);
        if (gaps.length > 1 && pitch >= DEFAULT_LINE_JOIN_GAP) limits.set(size, pitch * 1.25);
    }
    return limits;
}

/** Whether a line is long enough to have wrapped, not a one-line paragraph. */
function looksWrapped(line, next, gap, typicalWidth) {
    if (!line.width) return true;
    // In widely spaced text, a page of only short lines is a list or a letter,
    // or a narrow column if the next line goes on in lowercase.
    const minimum = gap > line.fontSize * 1.5 && !STARTS_LOWERCASE.test(next.text)
        ? line.fontSize * 15 : 0;
    return line.width >= Math.max(typicalWidth * 0.7, minimum);
}

function joinPdfLines(current, next) {
    // A soft hyphen between letters is the line break's. So is U+2010 before a
    // lowercase letter. An ASCII "-" is kept: "well-/known" looks the same.
    if ((/\p{L}\u00ad$/u.test(current) && /^\p{L}/u.test(next)) ||
        (/\p{L}\u2010$/u.test(current) && STARTS_LOWERCASE.test(next))) {
        return current.slice(0, -1) + next;
    }
    return current + (LINE_BREAKABLE_END.test(current) ? '' : ' ') + next;
}

function groupPdfParagraphs(orderedItems) {
    const lines = groupPdfLines(orderedItems);
    if (!lines.length) return [];
    const limits = lineJoinGaps(lines);
    const typicalWidth = quartile(lines.map((line) => line.width), 3);
    const paragraphs = [lines[0].text];
    for (let i = 1; i < lines.length; i++) {
        const prev = lines[i - 1];
        const line = lines[i];
        const gap = Math.abs(prev.y - line.y);
        const size = Math.round(line.fontSize);
        // A full line followed by a lowercase word goes on, whatever the page's
        // pitch, which single-spaced quotations of the same size can lower.
        const limit = STARTS_LOWERCASE.test(line.text)
            ? line.fontSize * WIDEST_LINE_SPACING : limits.get(size) || 0;
        const joins = gap < DEFAULT_LINE_JOIN_GAP ||
            (size === Math.round(prev.fontSize) && gap < limit && !LIST_LABEL.test(line.text) &&
                looksWrapped(prev, line, gap, typicalWidth));
        if (joins) paragraphs.push(joinPdfLines(paragraphs.pop(), line.text));
        else paragraphs.push(line.text);
    }
    // Any soft hyphen left is a drawn one: some PDFs map "-" to U+00AD.
    return paragraphs
        .map((text) => text.replace(/\u00ad/g, '-').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
}

async function readPageRows(pdf, pageNumber, options) {
    const page = await pdf.getPage(pageNumber);
    try {
        throwIfCancelled(options.isCurrent);
        if (typeof page.streamTextContent === 'function') {
            return await collectRowsFromPageStream(page, options);
        }
        const textContent = await page.getTextContent({ includeMarkedContent: false });
        throwIfCancelled(options.isCurrent);
        return collectPdfTextRows(textContent, options);
    } finally {
        if (typeof page.cleanup === 'function') {
            try { page.cleanup(); } catch { /* ignore */ }
        }
    }
}

/** Most lines of a running header or footer. */
const MAX_RUNNING_LINES = 3;
/** In points. Text of this size is no heading, also not above a diagram. */
const SMALL_FONT_SIZE = 11;
/** Pages compared with a page. Left and right pages can have other headers. */
const RUNNING_LINE_DISTANCES = [1, -1, 2, -2];
/** Top and bottom lines of the pages of each open document. */
const edgeLinesOfDocument = new WeakMap();

/** The first lines in the order of `rows`, each with its text from left to right. */
function firstLines(rows) {
    const lines = [];
    for (const row of rows) {
        const line = lines.at(-1);
        if (line && Math.abs(line.y - row.y) < 4) {
            line.rows.push(row);
        } else if (lines.length < MAX_RUNNING_LINES) {
            lines.push({ y: row.y, rows: [row] });
        } else break;
    }
    return lines.map((line) => {
        const text = line.rows.sort((a, b) => a.x - b.x).map((row) => row.str).join(' ')
            .replace(/\s+/g, ' ').trim();
        return { ...line, text, fontSize: Math.max(...line.rows.map((row) => row.fontSize)) };
    });
}

function edgeLines(rows) {
    const downwards = [...rows].sort((a, b) => b.y - a.y);
    return { top: firstLines(downwards), bottom: firstLines(downwards.reverse()) };
}

/** The same line on another page, where a page number is higher by `distance`. */
function isRunningLine(line, other, distance) {
    if (Math.abs(line.y - other.y) > 3) return false;
    const parts = line.text.split(/(\d+)/);
    const others = other.text.split(/(\d+)/);
    return parts.length === others.length && parts.every((part, index) => (
        part === others[index] || (index % 2 === 1 && Number(others[index]) - Number(part) === distance)));
}

/**
 * "Exercise 3" at the left or in the middle is a heading, also where each page
 * has the next one. At the right it is a header, as in "Smith 3".
 */
function isNumberedHeading({ text, rows: [first] }, rows) {
    if (!/^\p{L}+ \d+[.:]?$/u.test(text) || PDF_PAGE_NUMBER.test(text)) return false;
    const left = rows.reduce((least, row) => Math.min(least, row.x), Infinity);
    const right = rows.reduce((most, row) => Math.max(most, row.x + row.width), -Infinity);
    return first.x < (left + right) / 2;
}

/** Font size of most of the text. */
function bodyFontSize(rows) {
    const lengths = new Map();
    for (const { fontSize, str } of rows) {
        lengths.set(fontSize, (lengths.get(fontSize) || 0) + str.length);
    }
    return [...lengths].reduce((best, entry) => (entry[1] > best[1] ? entry : best), [0, 0])[0];
}

async function edgeLinesOfPage(pdf, pageNumber, options) {
    const pages = edgeLinesOfDocument.get(pdf);
    if (!pages.has(pageNumber)) {
        let rows = [];
        try {
            rows = await readPageRows(pdf, pageNumber, options);
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            // The page shows its own error when it is opened.
        }
        pages.set(pageNumber, edgeLines(rows));
    }
    return pages.get(pageNumber);
}

/**
 * Items of the running header and footer: lines at the edge of the page that
 * the pages around it have at the same place. Larger text is a heading.
 */
async function findRunningRows(pdf, pageNumber, rows, options) {
    if (!edgeLinesOfDocument.has(pdf)) edgeLinesOfDocument.set(pdf, new Map());
    const own = edgeLines(rows);
    edgeLinesOfDocument.get(pdf).set(pageNumber, own);
    const largest = Math.max(bodyFontSize(rows) * 1.1, SMALL_FONT_SIZE);
    const counts = { top: 0, bottom: 0 };
    for (const distance of RUNNING_LINE_DISTANCES) {
        const other = pageNumber + distance;
        if (other < 1 || other > pdf.numPages) continue;
        const lines = await edgeLinesOfPage(pdf, other, options);
        for (const edge of ['top', 'bottom']) {
            const isRunning = (line) => line.fontSize <= largest &&
                !(edge === 'top' && isNumberedHeading(line, rows)) &&
                lines[edge].some((candidate) => isRunningLine(line, candidate, distance));
            while (own[edge][counts[edge]] && isRunning(own[edge][counts[edge]])) counts[edge] += 1;
        }
    }
    const runningRows = (edge) => new Set(own[edge].slice(0, counts[edge]).flatMap((line) => line.rows));
    return { header: runningRows('top'), footer: runningRows('bottom') };
}

/** Speech blocks of one page. Running headers and footers can be skipped. */
export async function extractPdfPageBlocks(pdf, pageNumber, options = {}) {
    const n = Number(pageNumber);
    if (!pdf || typeof pdf.getPage !== 'function') {
        throw new Error('PDF document is not open');
    }
    if (!Number.isInteger(n) || n < 1 || n > pdf.numPages) {
        throw new Error('PDF page is out of range');
    }
    throwIfCancelled(options.isCurrent);
    const rows = await readPageRows(pdf, n, options);
    if (!rows.length) {
        throw new Error(
            'This PDF page has no extractable text. Scanned or image-only ' +
            'PDFs are not supported without OCR.');
    }
    const { header, footer } = await findRunningRows(pdf, n, rows, options);
    const running = (part) => pageBlocksFromRows([...part])
        .map((block) => ({ ...block, role: 'navigation' }));
    const blocks = pageBlocksFromRows(rows.filter((row) => !header.has(row) && !footer.has(row)));
    // A number next to the running header or footer is text, not the page number.
    if (header.size && blocks.length) delete blocks[0].role;
    if (footer.size && blocks.length) delete blocks.at(-1).role;
    return [
        ...running(header), ...blocks,
        // On a page with few lines, the same line can be the first and the last.
        ...running([...footer].filter((row) => !header.has(row))),
    ];
}

/**
 * Session-wide character budget: each page counts at most once as the user
 * navigates. Keeps open-time probing cheap (early exit) while still enforcing
 * MAX_PDF_DOCUMENT_TEXT_CHARS across the document lifetime.
 */
export function createPdfDocumentCharBudget() {
    return { chars: 0, countedPages: new Set() };
}

export function accountPdfPageChars(budget, pageNumber, blocks) {
    if (!budget || budget.countedPages.has(pageNumber)) return;
    const pageChars = (Array.isArray(blocks) ? blocks : []).reduce(
        (sum, block) => sum + String(block?.content || '').length, 0);
    const next = budget.chars + pageChars;
    if (next > MAX_PDF_DOCUMENT_TEXT_CHARS) {
        throw new Error(
            'This PDF exceeds the safe document text extraction limit.');
    }
    budget.chars = next;
    budget.countedPages.add(pageNumber);
}

/**
 * Probe pages (up to the document page count / MAX_PDF_PAGES) for extractable
 * text so image-only PDFs fail closed at open. Cancel via isCurrent().
 * Returns `{ firstTextPage }` for fresh-open activation.
 */
export async function assertPdfHasExtractableText(pdf, options = {}) {
    const probePages = Math.min(
        pdf.numPages,
        MAX_PDF_PAGES,
        Number.isInteger(options.probePages) ? options.probePages : pdf.numPages,
    );
    for (let pageNumber = 1; pageNumber <= probePages; pageNumber++) {
        throwIfCancelled(options.isCurrent);
        try {
            const blocks = await extractPdfPageBlocks(pdf, pageNumber, {
                maxChars: MAX_PDF_PAGE_TEXT_CHARS,
                isCurrent: options.isCurrent,
                attachStreamReader: options.attachStreamReader,
            });
            if (options.charBudget) {
                accountPdfPageChars(options.charBudget, pageNumber, blocks);
            }
            return { firstTextPage: pageNumber };
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            if (/exceeds the safe .*extraction limit/i.test(
                String(error?.message || error))) {
                throw error;
            }
            if (!/no extractable text/i.test(String(error?.message || error))) {
                throw error;
            }
        }
    }
    throw new Error(
        'This PDF has no extractable text. Scanned or image-only PDFs ' +
        'are not supported without OCR.');
}
