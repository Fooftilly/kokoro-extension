import {
    MAX_TEXT_DOCUMENT_BYTES,
    detectDocumentFormat,
    decodeTextDocument,
    parseTextDocument,
} from './document-formats.js';
import { isNoteMark, isOnlyLinks, skipRoleForElement } from './skip-rules.js';
import { MAX_DOCX_ARCHIVE_BYTES, parseDocxDocument } from './docx-reader.js';
import {
    DOCUMENT_EXPORT_LIMITS,
    MAX_EPUB_EXPORT_SECTION_BYTES,
    assertDocumentCollectionBudget,
    escapePlainTextAsHtml,
    toTextOnlyExportBlocks,
    blocksSpeakableCharCount,
} from './document-export-limits.js';
import {
    MAX_PDF_DOCUMENT_BYTES,
    accountPdfPageChars,
    assertPdfHasExtractableText,
    buildPdfPageToc,
    createPdfDocumentCharBudget,
    createPdfLoadingSession,
    destroyPdfSession,
    extractPdfPageBlocks,
    parsePdfPageHref,
    pdfPageHref,
} from './pdf-reader.js';
import {
    documentIdFromDigest,
    hexDigestFromBuffer,
    fingerprintChapterBlocks,
    buildProgressRecord,
    shouldAcceptProgressWrite,
    shouldPersistProgressUpdate,
    shouldOfferResumeChoice,
    resolveResumeTarget,
    planProgressRemove,
    applyProgressUpsertMutation,
    runExclusiveProgressMutation,
    isResumeLookupStillCurrent,
    readProgressRecord,
    buildBookmarkRecord,
    readBookmarks,
    planBookmarkAdd,
    planBookmarkRemove,
    planBookmarkClear,
    prepareBookmarkForCurrentToc,
    resolveBookmarkHeadingForBlock,
    resolveBookmarkJump,
    shouldAcceptReadingProgress,
    tocOccurrence,
    findTocOccurrence,
    adjacentSameFileEntries,
} from './reader-progress.js';
import './tts-providers.js';
import './local-voice-mixing.js';
import './read-later.js';
import { setUpReadLaterPanel } from './read-later-panel.js';

const ReadLater = globalThis.KokoroReadLater;

const fileInput = document.getElementById('fileInput');
const filePickerOverlay = document.getElementById('filePickerOverlay');
const openAnotherDocumentButton = document.getElementById('openAnotherDocument');
const cancelDocumentPickerButton = document.getElementById('cancelDocumentPicker');
const scanDocumentHeadings = document.getElementById('scanDocumentHeadings');
const chapterList = document.getElementById('chapterList');
const errorMsg = document.getElementById('errorMsg');
const chapterErrorMsg = document.getElementById('chapterError');
const loadingStatus = document.getElementById('loadingStatus');
const playerFrame = document.getElementById('playerFrame');
const sidebar = document.getElementById('sidebar');
const appContainer = document.querySelector('.app-container');
const resumeBanner = document.getElementById('resumeBanner');
const resumeBannerText = document.getElementById('resumeBannerText');
const resumeReadingButton = document.getElementById('resumeReading');
const startOverReadingButton = document.getElementById('startOverReading');
const clearReadingProgressButton = document.getElementById('clearReadingProgress');
const bookmarksPanel = document.getElementById('bookmarksPanel');
const bookmarkListEl = document.getElementById('bookmarkList');
const addBookmarkButton = document.getElementById('addBookmark');
const clearBookmarksButton = document.getElementById('clearBookmarks');

/**
 * Per-tab reader identity bound to the player iframe and chapter revision.
 */
function allocateReaderSessionId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    // Extension pages always expose Web Crypto; avoid Math.random (S2245 / CodeQL).
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return 'rs-' + hex;
}

const readerSessionId = allocateReaderSessionId();

(function bindPlayerFrameSession() {
    if (!playerFrame) return;
    // Unit tests mount a bare iframe with no src — skip rebinding.
    if (!playerFrame.getAttribute('src')) return;
    // Trusted extension entry only — never rebuild src from the live attribute
    // (Sonar S5696 / DOM XSS on tainted iframe src).
    playerFrame.setAttribute(
        'src',
        'overlay.html?waitForData=true&readerSessionId=' +
            encodeURIComponent(readerSessionId),
    );
})();

let book = null; // EPUB object
let textDocument = null; // parsed TXT/Markdown/HTML/DOCX document, not an EPUB archive
let pdfDocument = null; // open PDF.js document + metadata (#198)
let pendingPdfSession = null; // in-flight createPdfLoadingSession handle (#198)
let pdfjsApi = null; // packaged pdf.min.mjs module
let activeTextChapterWrite = Promise.resolve();
let currentChapterBlocks = []; // For tracking progress
let currentToc = []; // For resolving chapter titles
let currentActiveItem = null; // The selected TOC occurrence, not just its href
let flatToc = []; // Flattened list for Prev/Next navigation
let chapterRequestId = 0; // invalidates superseded chapter extraction
let playerWriteTail = Promise.resolve(); // prevents out-of-order storage writes
let fileRequestId = 0; // only the latest EPUB selection may replace the book
let activeFileReader = null; // abort abandoned disk reads when a new file is selected
const chapterTasks = new Map(); // book -> async chapter extractions still in progress
const retiringBooks = new Set(); // retain archives until new chapter data reaches player
const sectionUsers = new WeakMap(); // concurrent readers must not unload each other's DOM
let playerReloadRevision = 0; // correlate EPUB reloads with committed iframe content
let lastPublishedReload = null; // { revision, sourceBook, requestId }; only iframe acknowledgement releases archives
let playerSnapshot = null;
let renderedChapterRevision = null; // acknowledged by the embedded player
let renderedChapterHref = null; // playback href for the acknowledged revision
let renderedChapterItem = null; // TOC entry that revision was published for
let renderedNextChapter = null; // same next entry used for this revision's playback boundary
let renderedChapterRequestId = null;
let renderedChapterContinuous = false;
/** EPUB book that owns the ACK'd player revision (null for text). */
let renderedChapterSourceBook = null;
/** Text document that owns the ACK'd player revision (null for EPUB). */
let renderedTextDocument = null;
/** PDF document session that owns the ACK'd player revision (null otherwise). */
let renderedPdfDocument = null;
let lastContinuedRevision = null; // an ended chapter may advance only once
let deferredChapterEndRevision = null; // do not advance behind the open file picker
let readerPausedForPicker = false; // Close must suppress pending chapter autoplay
/** @type {{ documentId: string, name: string, size: number, format: string, progressRevision: number, openGeneration: number } | null} */
let currentDocumentMeta = null;
let progressSaveTimer = null;
let progressSaveInFlight = 0;
/** Validated resume target waiting on explicit Resume (never autoplays). */
let pendingResumeTarget = null;
/** Set while a saved record could not be matched; see keepsSavedProgress. */
let unmatchedResume = null;
// Bound the legacy flat pending* payload, which shares the extension quota.
const MAX_FLAT_PENDING_CONTENT_BYTES = 1_000_000;
/** Full chapter blocks for fingerprinting (independent of continuous-reader truncation). */
let currentChapterCanonicalBlocks = [];
/** Monotonic identity generation so stale hash completions cannot replace a newer commit. */
let documentIdentityGeneration = 0;
/** Monotonic open token for resume-lookup fencing across hash-failure clears. */
let documentOpenGeneration = 0;
/**
 * Last playback block for Add bookmark. Null until the acknowledged current
 * player revision reports progress (avoids image-only / late prior-chapter
 * events fencing the newly selected chapter).
 */
let lastKnownBlockIndex = null;
/** Its sentence within that block, counted from 0. */
let lastKnownSentenceIndex = 0;
/** Player reload revision that last reported a bookmarkable progress position. */
let bookmarkProgressRevision = null;

const prevChapterBtn = document.getElementById('prevChapter');
const nextChapterBtn = document.getElementById('nextChapter');

// The background broadcasts shortcuts to extension contexts, not to content
// scripts inside reader.html. Route them only to this reader's tab.
const readerTabId = browser.tabs.getCurrent().then(tab => tab?.id ?? null);
browser.runtime.onMessage.addListener(message => {
    if (message?.action !== 'KOKORO_READER_NAV') return;
    return readerTabId.then(tabId => {
        if (!Number.isInteger(tabId) || message.tabId !== tabId ||
            (message.direction !== 'NAV_NEXT' && message.direction !== 'NAV_PREV') ||
            !hasOpenDocument() || filePickerOverlay.style.display !== 'none') {
            return false;
        }
        playerFrame.contentWindow.postMessage(message.direction, window.location.origin);
        return true;
    });
});


// Clear stale storage before the first chapter write. An unawaited remove
// could otherwise finish after a fast first-chapter set and delete its data.
const initialPlayerCleanup = browser.storage.local.remove([
    'pendingText', 'pendingContent', 'pendingVoice', 'pendingTitle',
]).catch(error => {
    console.warn('Cannot clear previous reader audio data', error);
});

// Nothing reads this copy after the reader has closed.
window.addEventListener('pagehide', () => {
    void browser.storage.local.remove(['pendingText', 'pendingContent', 'pendingTitle']);
});

function postPlayerSnapshot() {
    if (!playerSnapshot) return;
    playerFrame.contentWindow.postMessage({
        type: 'KOKORO_READER_RELOAD',
        snapshot: {
            ...playerSnapshot,
            pendingAutoplay: playerSnapshot.pendingAutoplay && !readerPausedForPicker,
        },
    }, window.location.origin);
}

// A chapter can finish before the iframe's module installs its listener.
playerFrame.addEventListener('load', postPlayerSnapshot);

const dropZone = document.getElementById('dropZone');
const fileNameDisplay = document.getElementById('file-name-display');

// --- Event Listeners ---

function hasOpenDocument() {
    return Boolean(book || textDocument || pdfDocument);
}

async function ensurePdfjs() {
    if (pdfjsApi) return pdfjsApi;
    // Extension-packaged modules only (never CDN). Prefer runtime.getURL so
    // Jest can require(reader.js) without import.meta.
    const pdfUrl = typeof browser?.runtime?.getURL === 'function'
        ? browser.runtime.getURL('pdf.min.mjs')
        : 'pdf.min.mjs';
    const workerUrl = typeof browser?.runtime?.getURL === 'function'
        ? browser.runtime.getURL('pdf.worker.min.mjs')
        : 'pdf.worker.min.mjs';
    const mod = await import(pdfUrl);
    const api = mod?.default && typeof mod.default.getDocument === 'function'
        ? mod.default
        : mod;
    if (!api || typeof api.getDocument !== 'function') {
        throw new Error('Packaged PDF.js reader is unavailable');
    }
    if (api.GlobalWorkerOptions) {
        api.GlobalWorkerOptions.workerSrc = workerUrl;
    }
    pdfjsApi = api;
    return pdfjsApi;
}

async function disposePdfDocument(source) {
    if (!source) return;
    try {
        await destroyPdfSession(source);
    } catch (error) {
        console.warn('PDF cleanup failed', error);
    }
}

function cancelPendingPdfSession() {
    const pending = pendingPdfSession;
    pendingPdfSession = null;
    if (pending) void disposePdfDocument(pending);
}

function hideResumeBanner() {
    pendingResumeTarget = null;
    if (resumeBanner) resumeBanner.hidden = true;
    if (resumeBannerText) resumeBannerText.textContent = '';
}

/** Such as "block 3" or "block 3, sentence 2". */
function positionLabel(prefix, { blockIndex, sentenceIndex }) {
    return `${prefix}${blockIndex + 1}` +
        (sentenceIndex > 0 ? `, sentence ${sentenceIndex + 1}` : '');
}

function showResumeBanner(target) {
    pendingResumeTarget = target;
    if (!resumeBanner || !resumeBannerText) return;
    const position = positionLabel('block ', target);
    const place = target.label ? `"${target.label}" (${position})` : position;
    resumeBannerText.textContent =
        'Saved reading position found for this file: ' + place +
        '. Resume continues without starting audio automatically.';
    resumeBanner.hidden = false;
}

async function hashDocumentIdentity(file, format, buffer, identityGeneration) {
    const hex = await hexDigestFromBuffer(buffer);
    if (identityGeneration !== documentIdentityGeneration) return null;
    return {
        documentId: documentIdFromDigest(hex),
        name: file.name,
        size: Number.isFinite(file.size) ? file.size : 0,
        format,
        identityGeneration,
    };
}

function clearProgressSaveTimer() {
    clearTimeout(progressSaveTimer);
    progressSaveTimer = null;
    window.__kokoroProgressSaveTimerPending = false;
}

function commitDocumentIdentity(candidate, priorRevision = 0) {
    if (!candidate || candidate.identityGeneration !== documentIdentityGeneration) {
        return false;
    }
    clearProgressSaveTimer();
    currentDocumentMeta = {
        documentId: candidate.documentId,
        name: candidate.name,
        size: candidate.size,
        format: candidate.format,
        progressRevision: priorRevision + 1,
        openGeneration: ++documentOpenGeneration,
    };
    return true;
}

/** Open without durable resume when hashing fails; reject superseded hashes. */
function commitOrSkipDocumentIdentity(identity, priorRevision, identityGeneration) {
    if (identity && commitDocumentIdentity(identity, priorRevision)) return true;
    if (identityGeneration !== documentIdentityGeneration) return false;
    // Hash unavailable — keep the document usable without a progress identity.
    // Advance openGeneration so a later successful commit cannot reuse the
    // progressRevision/open token an in-flight resume lookup captured earlier.
    clearProgressSaveTimer();
    currentDocumentMeta = null;
    ++documentOpenGeneration;
    return true;
}

function progressWriteStillCurrent(write) {
    return shouldPersistProgressUpdate({
        resumeDecisionPending: Boolean(pendingResumeTarget),
    }) && shouldAcceptProgressWrite({
        writeRevision: write.writeRevision,
        currentRevision: currentDocumentMeta?.progressRevision,
        writeChapterRequestId: write.writeChapterRequestId,
        currentChapterRequestId: chapterRequestId,
        writeDocumentId: write.writeDocumentId,
        currentDocumentId: currentDocumentMeta?.documentId,
    });
}

async function flushProgressSave(write, record) {
    progressSaveInFlight += 1;
    window.__kokoroProgressSaveInFlight = progressSaveInFlight;
    try {
        if (!progressWriteStillCurrent(write)) return;
        try {
            await applyProgressUpsertMutation({
                record,
                getStore: () => browser.storage.local.get(null),
                setStore: (patch) => browser.storage.local.set(patch),
                removeKeys: (keys) => browser.storage.local.remove(keys),
                isCurrent: () => progressWriteStillCurrent(write),
            });
        } catch (error) {
            console.warn('Cannot persist reader progress', error);
        }
    } finally {
        progressSaveInFlight = Math.max(0, progressSaveInFlight - 1);
        window.__kokoroProgressSaveInFlight = progressSaveInFlight;
    }
}

/** The heading that holds the saved block, not the first one in its file. */
function resumeHeading(target, blocks) {
    return resolveBookmarkHeadingForBlock({
        flatToc,
        blocks,
        blockIndex: target.blockIndex,
        fallbackItem: findTocOccurrence(
            flatToc, target.chapterHref, target.chapterOccurrence),
    });
}

/**
 * Offer Resume when the saved position still exists in this chapter. Otherwise
 * keep the record, which may match again under the other heading-scan setting.
 * @returns {boolean} whether the Resume banner is shown
 */
function offerSavedPosition(record, blocks, firstHref) {
    const target = resolveResumeTarget({
        record,
        flatToc,
        chapterFingerprint: fingerprintChapterBlocks(blocks),
        chapterBlockCount: blocks.length,
    });
    if (!target.ok) {
        unmatchedResume = { requestId: chapterRequestId, openingBlock: null };
        return false;
    }
    if (!shouldOfferResumeChoice(target, firstHref)) return false;
    showResumeBanner({
        ...target, label: resumeHeading(target, blocks)?.label || target.label,
    });
    return true;
}

/**
 * The player reports its opening block before anything has been read. That is
 * the first block with speech, so not always block 0.
 */
function keepsSavedProgress(blockIndex) {
    if (unmatchedResume?.requestId === chapterRequestId) {
        unmatchedResume.openingBlock ??= blockIndex;
        if (unmatchedResume.openingBlock === blockIndex) return true;
    }
    unmatchedResume = null;
    return false;
}

function scheduleProgressSave(blockIndex, sentenceIndex) {
    // Overlay init emits progress at block 0 while the resume banner is up.
    // Persisting that would clobber the saved position before the user chooses.
    // Explicit Play dismisses the banner via KOKORO_READER_RESUMED so later
    // progress is saved again.
    if (!shouldPersistProgressUpdate({ resumeDecisionPending: Boolean(pendingResumeTarget) })) {
        return;
    }
    if (keepsSavedProgress(blockIndex)) return;
    const meta = currentDocumentMeta;
    if (!meta?.documentId) return;
    const playbackBlocks = currentChapterBlocks;
    const fingerprintBlocks = currentChapterCanonicalBlocks.length > 0
        ? currentChapterCanonicalBlocks
        : playbackBlocks;
    // Prefer the href for the in-flight or acknowledged reload — never the
    // previous subsection's href while a new continuous chapter is publishing.
    const chapterHref = lastPublishedReload?.chapterHref
        || renderedChapterHref
        || currentActiveItem?.href;
    const chapterItem = lastPublishedReload?.chapterItem
        || renderedChapterItem
        || currentActiveItem;
    const write = {
        writeRevision: meta.progressRevision,
        writeChapterRequestId: chapterRequestId,
        writeDocumentId: meta.documentId,
    };
    if (!Array.isArray(playbackBlocks) || playbackBlocks.length === 0) return;
    if (!Number.isInteger(blockIndex) || blockIndex < 0 ||
        blockIndex >= playbackBlocks.length) {
        return;
    }
    let record;
    try {
        record = buildProgressRecord({
            documentId: write.writeDocumentId,
            name: meta.name,
            size: meta.size,
            format: meta.format,
            chapterHref,
            chapterOccurrence: tocOccurrence(flatToc, chapterItem),
            blockIndex,
            sentenceIndex,
            chapterFingerprint: fingerprintChapterBlocks(fingerprintBlocks),
            revision: write.writeRevision,
            updatedAt: Date.now(),
        });
    } catch (error) {
        console.warn('Skipping invalid reader progress record', error);
        return;
    }
    clearProgressSaveTimer();
    window.__kokoroProgressSaveTimerPending = true;
    progressSaveTimer = setTimeout(() => {
        window.__kokoroProgressSaveTimerPending = false;
        void flushProgressSave(write, record);
    }, 400);
}

async function clearCurrentDocumentProgress() {
    clearProgressSaveTimer();
    const id = currentDocumentMeta?.documentId;
    hideResumeBanner();
    if (!id) return;
    // Bump revision so an in-flight flush that already passed clearTimeout
    // fails progressWriteStillCurrent and cannot restore the cleared record.
    if (currentDocumentMeta) {
        currentDocumentMeta = {
            ...currentDocumentMeta,
            progressRevision: (currentDocumentMeta.progressRevision || 0) + 1,
        };
    }
    await removeStoredProgress(id);
}

async function removeStoredProgress(documentId) {
    try {
        await runExclusiveProgressMutation(async () => {
            const stored = await browser.storage.local.get(null);
            const plan = planProgressRemove(stored || {}, documentId);
            if (plan.set && Object.keys(plan.set).length) {
                await browser.storage.local.set(plan.set);
            }
            if (plan.remove.length) await browser.storage.local.remove(plan.remove);
        });
    } catch (error) {
        console.warn('Cannot clear reader progress', error);
    }
}

function activateFirstPlayableChapter(continuePlaying = false, forcedStartIndex = null) {
    // Prefer a document-specific start (e.g. first PDF page with extractable text)
    // when no saved resume target applies; fall back to TOC order.
    const preferredHref = pdfDocument?.firstTextHref || null;
    const item = (preferredHref && flatToc.find((entry) => entry.href === preferredHref))
        || flatToc[0];
    if (!item) return;
    activateChapter(item, continuePlaying, forcedStartIndex);
}

function hideBookmarksPanel() {
    if (bookmarksPanel) bookmarksPanel.hidden = true;
    if (bookmarkListEl) bookmarkListEl.innerHTML = '';
    if (clearBookmarksButton) clearBookmarksButton.hidden = true;
}

function currentBookmarkChapterHref() {
    // Prefer the sidebar-highlighted heading so Add does not keep a stale
    // file-level href after playback advances within the same XHTML file.
    return currentActiveItem?.href
        || lastPublishedReload?.chapterHref
        || renderedChapterHref
        || flatToc[0]?.href
        || null;
}

function currentBookmarkFingerprint() {
    const blocks = currentChapterCanonicalBlocks.length > 0
        ? currentChapterCanonicalBlocks
        : currentChapterBlocks;
    return fingerprintChapterBlocks(blocks);
}

function canAddBookmarkHere() {
    const blocks = currentChapterCanonicalBlocks.length > 0
        ? currentChapterCanonicalBlocks
        : currentChapterBlocks;
    return Boolean(currentDocumentMeta?.documentId) &&
        shouldAcceptReadingProgress({
            messageRevision: bookmarkProgressRevision,
            renderedChapterRevision,
            renderedChapterRequestId,
            chapterRequestId,
        }) &&
        Number.isInteger(lastKnownBlockIndex) &&
        lastKnownBlockIndex >= 0 &&
        Array.isArray(blocks) &&
        lastKnownBlockIndex < blocks.length;
}

function updateAddBookmarkEnabled() {
    if (addBookmarkButton) addBookmarkButton.disabled = !canAddBookmarkHere();
}

function resetBookmarkProgressFence() {
    lastKnownBlockIndex = null;
    lastKnownSentenceIndex = 0;
    bookmarkProgressRevision = null;
    updateAddBookmarkEnabled();
}

function appendBookmarkListItem(bookmark) {
    const li = document.createElement('li');
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'nav-btn bookmark-go';
    go.textContent = bookmark.label || 'Bookmark';
    go.title = positionLabel(`${bookmark.chapterHref || 'chapter'} · block `, bookmark);
    go.addEventListener('click', () => { goToBookmark(bookmark); });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'nav-btn bookmark-remove';
    remove.setAttribute('aria-label', 'Remove bookmark');
    remove.textContent = '×';
    remove.addEventListener('click', () => { void removeBookmark(bookmark.id); });
    li.append(go, remove);
    bookmarkListEl.appendChild(li);
}

async function refreshBookmarksPanel() {
    const documentId = currentDocumentMeta?.documentId;
    if (!documentId || !bookmarksPanel || !bookmarkListEl) {
        hideBookmarksPanel();
        return;
    }
    bookmarksPanel.hidden = false;
    let bookmarks = [];
    try {
        const stored = await browser.storage.local.get(null);
        if (currentDocumentMeta?.documentId !== documentId) return;
        bookmarks = readBookmarks(stored || {}, documentId);
    } catch (error) {
        console.warn('Cannot read reader bookmarks', error);
    }
    bookmarkListEl.innerHTML = '';
    for (const bookmark of bookmarks) appendBookmarkListItem(bookmark);
    if (clearBookmarksButton) {
        clearBookmarksButton.hidden = bookmarks.length === 0;
    }
    updateAddBookmarkEnabled();
}

async function persistBookmarkPlan(plan) {
    if (plan.set && Object.keys(plan.set).length) {
        await browser.storage.local.set(plan.set);
    }
    if (plan.remove.length) await browser.storage.local.remove(plan.remove);
}

async function addBookmarkAtCurrentPosition() {
    const meta = currentDocumentMeta;
    if (!canAddBookmarkHere() || !meta?.documentId) return;
    const chapterHref = currentBookmarkChapterHref();
    const chapterOccurrence = tocOccurrence(flatToc, currentActiveItem);
    const blockIndex = lastKnownBlockIndex;
    const sentenceIndex = lastKnownSentenceIndex;
    const chapterLabel = prepareBookmarkForCurrentToc(
        { chapterHref, chapterOccurrence }, flatToc,
    ).item?.label || 'Chapter';
    let bookmark;
    try {
        bookmark = buildBookmarkRecord({
            id: `bm_${Date.now().toString(36)}_${blockIndex}`,
            documentId: meta.documentId,
            label: positionLabel(`${chapterLabel} · `, { blockIndex, sentenceIndex }),
            chapterHref,
            chapterOccurrence,
            blockIndex,
            sentenceIndex,
            chapterFingerprint: currentBookmarkFingerprint(),
            createdAt: Date.now(),
        });
    } catch (error) {
        console.warn('Skipping invalid reader bookmark', error);
        return;
    }
    try {
        await runExclusiveProgressMutation(async () => {
            const stored = await browser.storage.local.get(null);
            const plan = planBookmarkAdd(stored || {}, bookmark);
            await persistBookmarkPlan(plan);
        });
    } catch (error) {
        console.warn('Cannot save reader bookmark', error);
        return;
    }
    await refreshBookmarksPanel();
}

async function removeBookmark(bookmarkId) {
    const documentId = currentDocumentMeta?.documentId;
    if (!documentId || !bookmarkId) return;
    try {
        await runExclusiveProgressMutation(async () => {
            const stored = await browser.storage.local.get(null);
            const plan = planBookmarkRemove(stored || {}, documentId, bookmarkId);
            await persistBookmarkPlan(plan);
        });
    } catch (error) {
        console.warn('Cannot remove reader bookmark', error);
        return;
    }
    await refreshBookmarksPanel();
}

async function clearAllBookmarksForDocument() {
    const documentId = currentDocumentMeta?.documentId;
    if (!documentId) return;
    try {
        await runExclusiveProgressMutation(async () => {
            const plan = planBookmarkClear({}, documentId);
            await persistBookmarkPlan(plan);
        });
    } catch (error) {
        console.warn('Cannot clear reader bookmarks', error);
        return;
    }
    await refreshBookmarksPanel();
}

function goToBookmark(bookmark) {
    if (!bookmark || flatToc.length === 0) return;
    hideResumeBanner();
    const { item, record } = prepareBookmarkForCurrentToc(bookmark, flatToc);
    if (!item || !record) {
        chapterErrorMsg.textContent =
            'That bookmark chapter is not in the current chapter list ' +
            '(try the other heading-scan setting).';
        chapterErrorMsg.hidden = false;
        return;
    }
    // Validate fingerprint after blocks load; never autoplay.
    // Use the TOC-aligned record so fragment vs publisher href still validates.
    activateChapter(item, false, null, { bookmarkJump: record });
}

function applyBookmarkJumpPlayback(bookmark, blocks) {
    const jump = resolveBookmarkJump({
        bookmark,
        flatToc,
        blocks,
        chapterFingerprint: fingerprintChapterBlocks(blocks),
    });
    if (jump.outdated) {
        chapterErrorMsg.textContent =
            'Bookmark is outdated for this chapter; starting at the beginning.';
        chapterErrorMsg.hidden = false;
    }
    // Remap sidebar + player chapter href to the heading that owns the block
    // so continuous handoff does not replay that section.
    if (jump.item?.href && jump.item !== currentActiveItem) {
        selectActiveChapter(jump.item);
        updateNavButtons();
    }
    return jump;
}

async function offerResumeOrStart() {
    hideResumeBanner();
    const meta = currentDocumentMeta;
    const documentId = meta?.documentId;
    const openGeneration = meta?.openGeneration;
    if (!documentId || flatToc.length === 0) {
        activateFirstPlayableChapter();
        return;
    }
    let record = null;
    try {
        const stored = await browser.storage.local.get(null);
        // Same-file re-open and hash-failure clears bump openGeneration; a
        // different file changes documentId. Leave the newer commit's
        // offerResumeOrStart to drive activation. Failed/cancelled selections
        // never commit, so openGeneration stays put and this lookup proceeds.
        if (!isResumeLookupStillCurrent({
            capturedDocumentId: documentId,
            capturedOpenGeneration: openGeneration,
            currentMeta: currentDocumentMeta,
        })) return;
        record = readProgressRecord(stored || {}, documentId);
    } catch (error) {
        console.warn('Cannot read saved reader progress', error);
    }
    if (!isResumeLookupStillCurrent({
        capturedDocumentId: documentId,
        capturedOpenGeneration: openGeneration,
        currentMeta: currentDocumentMeta,
    })) return;
    if (!record) {
        activateFirstPlayableChapter();
        return;
    }
    // The other heading-scan setting lists the same file under another href.
    const saved = prepareBookmarkForCurrentToc(record, flatToc);
    // Load the saved chapter at index 0 (no autoplay). After blocks are ready,
    // validate fingerprint/range and offer Resume without unexpected audio.
    activateChapter(saved.item || flatToc[0], false, 0,
        { resumeCandidate: saved.record || record });
}

function resetPickerState() {
    fileInput.value = '';
    if (fileNameDisplay) fileNameDisplay.textContent = 'No file selected.';
    errorMsg.style.display = 'none';
    errorMsg.textContent = '';
    loadingStatus.style.display = 'none';
    cancelDocumentPickerButton.hidden = !hasOpenDocument();
}

function openDocumentPicker() {
    resetPickerState();
    clearPickerDragState();
    filePickerOverlay.style.display = 'flex';
}

function resumeAutoplayForNewDocument() {
    if (!readerPausedForPicker) return;
    readerPausedForPicker = false;
    // An explicit successful document replacement restores its autoplay preference.
    playerFrame.contentWindow.postMessage('RESUME_READER_AUTOPLAY', window.location.origin);
}

function cancelDocumentPicker() {
    if (filePickerOverlay.style.display === 'none' || !hasOpenDocument()) return;
    // Never leave the first-load reader empty; once a new text chapter commits
    // and closes the picker, Cancel can no longer roll it back.
    // Cancel an in-flight file read or EPUB open/TOC scan without altering
    // the already committed chapter/player, even if old promises settle later.
    ++fileRequestId;
    ++documentIdentityGeneration;
    cancelPendingPdfSession();
    if (activeFileReader && activeFileReader.readyState === FileReader.LOADING &&
        typeof activeFileReader.abort === 'function') {
        activeFileReader.abort();
    }
    resetPickerState();
    clearPickerDragState();
    filePickerOverlay.style.display = 'none';
    if (deferredChapterEndRevision !== null) {
        continueAfterChapter(deferredChapterEndRevision);
    }
}

openAnotherDocumentButton.addEventListener('click', openDocumentPicker);
cancelDocumentPickerButton.addEventListener('click', cancelDocumentPicker);
window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && filePickerOverlay.style.display !== 'none') {
        cancelDocumentPicker();
    }
});

fileInput.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) handleFile(file);
});

// --- Pasted text (#202) ---

/** About three and a half hours of speech. */
const MAX_PASTED_CHARACTERS = 200_000;
const pasteText = document.getElementById('pasteText');

function updatePasteCount() {
    const left = MAX_PASTED_CHARACTERS - pasteText.value.length;
    document.getElementById('pasteCount').textContent = left < 0
        ? `${(-left).toLocaleString('en')} characters too many`
        : `${left.toLocaleString('en')} characters left`;
}

function pastedFile() {
    return new File([pasteText.value], 'Pasted text', { type: 'text/plain' });
}

function showPasteProblem() {
    let problem = '';
    if (!pasteText.value.trim()) problem = 'Paste or type some text first.';
    else if (pasteText.value.length > MAX_PASTED_CHARACTERS) {
        problem = 'The text is too long. The limit is ' +
            `${MAX_PASTED_CHARACTERS.toLocaleString('en')} characters.`;
    }
    errorMsg.textContent = problem;
    errorMsg.style.display = problem ? 'block' : 'none';
    if (problem) pasteText.focus();
    return Boolean(problem);
}

if (pasteText) {
    updatePasteCount();
    pasteText.addEventListener('input', updatePasteCount);
    document.getElementById('pasteForm').addEventListener('submit', (event) => {
        event.preventDefault();
        if (!showPasteProblem()) void handleFile(pastedFile(), { pasted: true });
    });
    document.getElementById('clearPastedText').addEventListener('click', () => {
        pasteText.value = '';
        updatePasteCount();
        pasteText.focus();
    });
    document.getElementById('savePastedText').addEventListener('click', () => {
        if (showPasteProblem()) return;
        const link = document.createElement('a');
        link.href = URL.createObjectURL(pastedFile());
        link.download = 'Pasted text.txt';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    });
    // The popup's "Paste Text" button opens this page with #paste.
    if (window.location.hash === '#paste') {
        pasteText.focus();
        // The player takes the focus once when it starts.
        playerFrame.addEventListener('load', () => pasteText.focus(), { once: true });
    }
}

// Drag and Drop Handling — highlight the full picker overlay (#17), not only
// the dashed drop card. Depth counting ignores child enter/leave flicker.
let pickerDragDepth = 0;

function preventDefaults(e) {
    e.preventDefault();
    e.stopPropagation();
}

function setPickerDragActive(active) {
    filePickerOverlay.classList.toggle('drag-active', active);
    dropZone.classList.toggle('drag-active', active);
}

function clearPickerDragState() {
    pickerDragDepth = 0;
    setPickerDragActive(false);
}

['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
    filePickerOverlay.addEventListener(eventName, preventDefaults, false);
});

filePickerOverlay.addEventListener('dragenter', () => {
    pickerDragDepth += 1;
    setPickerDragActive(true);
}, false);

filePickerOverlay.addEventListener('dragleave', () => {
    pickerDragDepth = Math.max(0, pickerDragDepth - 1);
    if (pickerDragDepth === 0) setPickerDragActive(false);
}, false);

filePickerOverlay.addEventListener('drop', (e) => {
    pickerDragDepth = 0;
    setPickerDragActive(false);
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleFile(file);
}, false);

function handleFile(file, { pasted = false } = {}) {
    return replaceDocument(file.name, async (requestId) => {
        const format = detectDocumentFormat(file);
        if (format === 'epub') await loadEpub(file, requestId);
        else if (format === 'pdf') await loadPdfDocument(file, requestId);
        else await loadTextDocument(file, format, requestId, pasted);
    });
}

/** Load another document, and close the picker once it has taken over. */
async function replaceDocument(name, load) {
    const requestId = ++fileRequestId;
    // Aborting abandoned reads prevents large EPUB buffers from accumulating
    // when a second file is selected before the first read completes.
    cancelPendingPdfSession();
    if (activeFileReader && activeFileReader.readyState === FileReader.LOADING &&
        typeof activeFileReader.abort === 'function') {
        activeFileReader.abort();
    }
    errorMsg.style.display = 'none';
    loadingStatus.textContent = 'Loading document...';
    loadingStatus.style.display = 'block';

    if (fileNameDisplay) fileNameDisplay.textContent = name;

    try {
        await load(requestId);
        // Only a successfully parsed and current document may hide the picker.
        if (requestId === fileRequestId) {
            clearPickerDragState();
            filePickerOverlay.style.display = 'none';
            cancelDocumentPickerButton.hidden = !hasOpenDocument();
        }
    } catch (err) {
        if (requestId !== fileRequestId) return;
        console.error('Document loading failed:', err);
        errorMsg.textContent = 'Failed to load document: ' + String(err.message || err);
        errorMsg.style.display = 'block';
    } finally {
        if (requestId === fileRequestId) loadingStatus.style.display = 'none';
    }
}

document.getElementById('toggleSidebar').addEventListener('click', () => {
    appContainer.classList.add('sidebar-hidden');
    const showButton = document.getElementById('showSidebarBtn');
    showButton.style.display = 'block';
    showButton.focus();
});

document.getElementById('showSidebarBtn').addEventListener('click', () => {
    appContainer.classList.remove('sidebar-hidden');
    document.getElementById('showSidebarBtn').style.display = 'none';
    document.getElementById('toggleSidebar').focus();
});

// EPUB.js preserves raw navigation hrefs, which are relative to the
// navigation (or NCX) file, while Spine.get() expects OPF-relative hrefs.
// Normalize links only to actual spine sections, preserving order, labels,
// hierarchy, and fragments. Unresolvable/external paths stay non-playable.
function normalizePublisherToc(items, sourceBook) {
    const navPath = sourceBook.packaging?.navPath || sourceBook.packaging?.ncxPath;
    const origin = 'https://epub.invalid/';
    const base = navPath ? new URL(navPath.replace(/^\/+/, ''), origin) : null;
    const normalize = item => {
        let href = '';
        if (typeof item.href === 'string' && item.href.trim()) {
            const raw = item.href.trim();
            const hash = raw.indexOf('#');
            const path = hash < 0 ? raw : raw.slice(0, hash);
            const fragment = hash < 0 ? '' : raw.slice(hash);
            // Interpret hrefs relative to the EPUB navigation document first.
            // Otherwise "chapter.xhtml" can wrongly select a root-level
            // chapter instead of "Nav/chapter.xhtml". A fragment-only href
            // targets the nav document itself when that file is in the spine.
            let section = null;
            if (base) {
                try {
                    const resolved = new URL(path || '', base);
                    if (resolved.origin === base.origin) {
                        section = sourceBook.spine.get(
                            decodeURIComponent(resolved.pathname.slice(1)));
                    }
                } catch (error) {
                    console.warn('Ignoring invalid publisher TOC path', path, error);
                }
            }
            // Some EPUB manifests use already-OPF-relative links; accept
            // those when the navigation-relative target is not a spine item.
            if (!section && path && !/^[a-z][a-z0-9+.-]*:/i.test(path) &&
                !path.startsWith('//')) {
                section = sourceBook.spine.get(path);
            }
            if (section) href = section.href + fragment;
        }
        return {
            ...item,
            href,
            subitems: (item.subitems || item.items || []).map(normalize),
        };
    };
    return items.map(normalize);
}

function hasPlayableTocEntry(items) {
    return items.some(item => Boolean(item.href) ||
        hasPlayableTocEntry(item.subitems || item.items || []));
}

// EPUB publisher TOC fragments may be URI-encoded even though the extracted
// DOM element IDs are Unicode strings. Keep malformed escapes as literals so
// a corrupt anchor cannot crash either chapter loading or progress syncing.
function decodedChapterId(fragment) {
    try {
        return decodeURIComponent(fragment);
    } catch (error) {
        console.warn('Invalid EPUB chapter fragment encoding', fragment, error);
        return fragment;
    }
}

// --- EPUB Logic ---

async function readDocumentBuffer(file) {
    const reader = new FileReader();
    activeFileReader = reader;
    try {
        return await new Promise((resolve, reject) => {
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error || new Error('Cannot read file'));
            reader.onabort = () => reject(new DOMException('File read cancelled', 'AbortError'));
            try {
                reader.readAsArrayBuffer(file);
            } catch (error) {
                reject(error);
            }
        });
    } finally {
        if (activeFileReader === reader) activeFileReader = null;
    }
}

async function resolveEpubToc(candidate, requestId) {
    const publisherToc = candidate.navigation?.toc || [];
    // The EPUB's own navigation is authoritative. Heading scanning is an
    // opt-in alternative, except for books without a publisher TOC.
    const scan = scanDocumentHeadings.checked || publisherToc.length === 0;
    if (scan) loadingStatus.textContent = 'Scanning for chapters...';
    const discovered = scan
        ? await getEnrichedToc(candidate, () => requestId === fileRequestId)
        : publisherToc;
    if (requestId !== fileRequestId) return null;
    // Heading-scan links come from Section.href and are already relative
    // to the OPF. Do not resolve them against the nav document again:
    // same-name chapters in different directories would be conflated.
    // If no headings were found, the scanner returns the original
    // publisher array by identity; those raw links still need resolving.
    const toc = scan && discovered !== publisherToc
        ? discovered
        : normalizePublisherToc(discovered, candidate);
    if (!hasPlayableTocEntry(toc)) throw new Error('EPUB contains no readable chapters');
    return toc;
}

function commitOpenedEpub(candidate, toc) {
    const oldBook = book;
    const oldPdf = pdfDocument;
    chapterRequestId++;
    book = candidate;
    textDocument = null;
    pdfDocument = null;
    deferredChapterEndRevision = null;
    if (oldBook) retiringBooks.add(oldBook);
    if (oldPdf) void disposePdfDocument(oldPdf);
    currentChapterBlocks = [];
    currentChapterCanonicalBlocks = [];
    currentActiveItem = null;
    currentToc = toc;
    resumeAutoplayForNewDocument();
    renderChapterList(toc, { autoActivate: false });
}

async function loadEpub(file, requestId) {
    const bookData = await readDocumentBuffer(file);
    if (requestId !== fileRequestId) return;
    if (!(bookData instanceof ArrayBuffer)) {
        throw new Error('EPUB file did not contain binary data');
    }
    // Hash in parallel with open/TOC so identity is ready for resume without
    // delaying EPUB.js construction (and without changing first-tick open race tests).
    // Do not assign currentDocumentMeta until the candidate is committed.
    const identityGeneration = ++documentIdentityGeneration;
    const priorProgressRevision = currentDocumentMeta?.progressRevision || 0;
    const identityPromise = hashDocumentIdentity(
        file, 'epub', bookData, identityGeneration).catch((error) => {
        console.warn('Cannot hash document for reader progress', error);
        return null;
    });

    // Keep the existing book and player intact until the replacement has
    // parsed successfully. Failed selections must not destroy a working book.
    // EPUB.js constructor-triggered open failures emit "openFailed" without
    // rejecting book.ready. Construct an unopened book and await open() itself:
    // invalid ZIP/container/package errors then reject into handleFile().
    const candidate = ePub();
    let committed = false;
    try {
        await candidate.open(bookData);
        await candidate.ready;
        if (requestId !== fileRequestId) return;

        const toc = await resolveEpubToc(candidate, requestId);
        if (!toc || requestId !== fileRequestId) return;

        const identity = await identityPromise;
        if (requestId !== fileRequestId) return;
        if (!commitOrSkipDocumentIdentity(
            identity, priorProgressRevision, identityGeneration)) return;

        commitOpenedEpub(candidate, toc);
        committed = true;
        resetBookmarkProgressFence();
        await offerResumeOrStart();
        await refreshBookmarksPanel();
    } finally {
        // A failed/superseded candidate must not retain its ZIP and section
        // documents. Only the successfully committed book remains owned here.
        if (!committed) disposeBook(candidate);
    }
}

// Non-EPUB formats, including DOCX, use a single synthetic chapter and the same
// sendToPlayer() storage/iframe path as EPUB. No fake EPUB.js Book is created.
async function loadTextDocument(file, format, requestId, pasted = false) {
    const sizeLimit = format === 'docx' ? MAX_DOCX_ARCHIVE_BYTES : MAX_TEXT_DOCUMENT_BYTES;
    if (Number.isFinite(file.size) && file.size > sizeLimit) {
        throw new Error(format === 'docx'
            ? 'DOCX files larger than 24 MiB are not supported'
            : 'Text documents larger than 4 MiB are not supported');
    }
    const bytes = await readDocumentBuffer(file);
    if (requestId !== fileRequestId) return;
    const identityGeneration = ++documentIdentityGeneration;
    const priorProgressRevision = currentDocumentMeta?.progressRevision || 0;
    // Without an identity no position or bookmark of a pasted text is stored.
    const identityPromise = pasted ? null : hashDocumentIdentity(
        file, format, bytes, identityGeneration).catch((error) => {
        console.warn('Cannot hash document for reader progress', error);
        return null;
    });
    const blocks = format === 'docx'
        ? await parseDocxDocument(bytes)
        : parseTextDocument(format, decodeTextDocument(bytes));
    if (requestId !== fileRequestId) return;
    const identity = await identityPromise;
    if (requestId !== fileRequestId) return;
    if (!commitOrSkipDocumentIdentity(
        identity, priorProgressRevision, identityGeneration)) return;

    commitTextDocument({ blocks, title: file.name, pasted },
        [{ href: 'document:0', label: file.name }]);
    resetBookmarkProgressFence();
    await offerResumeOrStart();
    await refreshBookmarksPanel();
    // Parsing and rendering the chapter list commit the replacement. The
    // async player write must *not* keep Cancel visible after this point.
    // Subsequent storage failures are reported by startTextChapterLoad() in
    // the reader's visible alert, without rolling back a committed document.
}

function commitTextDocument(source, toc) {
    // Preserve the existing EPUB if reading/parsing fails, and hand its image
    // URLs over only after the text chapter has rendered in the iframe.
    const oldBook = book;
    const oldPdf = pdfDocument;
    chapterRequestId++;
    book = null;
    textDocument = source;
    pdfDocument = null;
    deferredChapterEndRevision = null;
    if (oldBook) retiringBooks.add(oldBook);
    if (oldPdf) void disposePdfDocument(oldPdf);
    currentChapterBlocks = source.blocks;
    currentChapterCanonicalBlocks = source.blocks;
    currentActiveItem = null;
    currentToc = toc;
    resumeAutoplayForNewDocument();
    renderChapterList(currentToc, { autoActivate: false });
}

// --- Reading list (#201) ---
// The queue is one document whose chapters are the articles.

const articleHref = (id) => 'article:' + id;
const articleId = (item) => item.href.slice('article:'.length);
/** A backend that is down fails for every article; do not go through them all. */
const MAX_FAILURES_IN_A_ROW = 3;

/** The queue, and the current article even if it is not queued any more. */
function articleToc(list, currentItem = null) {
    const known = new Map(currentToc.map((item) => [item.href, item]));
    const toc = list
        .filter((article) => article.status === 'queued' || articleHref(article.id) === currentItem?.href)
        .map((article) => known.get(articleHref(article.id)) ||
            { href: articleHref(article.id), label: article.title });
    if (currentItem && !toc.includes(currentItem)) {
        toc.splice(Math.min(textDocument.position, toc.length), 0, currentItem);
    }
    return toc;
}

function playArticle(id) {
    return replaceDocument('Reading list', async (requestId) => {
        const list = await ReadLater.readList(browser.storage.local);
        if (requestId !== fileRequestId) return;
        const article = list.find((candidate) => candidate.id === id);
        if (!article) throw new Error('The article is no longer in the reading list.');
        commitOrSkipDocumentIdentity(null, 0, ++documentIdentityGeneration);
        const item = { href: articleHref(id), label: article.title };
        currentToc = [item];
        commitTextDocument({
            blocks: [], title: 'Reading list', isReadingList: true,
            position: 0, // of the current article in the stored list
            failuresInARow: 0,
        }, articleToc(list, item));
        hideResumeBanner();
        hideBookmarksPanel();
        activateChapter(item);
    });
}

/** Where to start: at the saved position of an article that is not finished. */
async function articleStart(documentId, article, blocks) {
    if (article?.status === 'done') return { blockIndex: 0 };
    const stored = await browser.storage.local.get(null);
    const saved = readProgressRecord(stored || {}, documentId);
    return Number.isInteger(saved?.blockIndex) && saved.blockIndex < blocks.length
        ? saved : { blockIndex: 0 };
}

async function startArticleLoad(item) {
    const source = textDocument;
    const requestId = ++chapterRequestId;
    const isCurrent = () => source === textDocument && requestId === chapterRequestId;
    clearProgressSaveTimer();
    resetBookmarkProgressFence();
    chapterErrorMsg.hidden = true;
    chapterErrorMsg.textContent = '';
    const id = articleId(item);
    try {
        const [list, stored] = await Promise.all([
            ReadLater.readList(browser.storage.local), ReadLater.readBlocks(browser.storage.local, id),
        ]);
        if (!isCurrent()) return;
        if (!stored) throw new Error('its text is no longer stored in this browser.');
        const blocks = stored.map((block) => (
            { ...block, html: escapePlainTextAsHtml(block.content), ids: [] }));
        const documentId = documentIdFromDigest(id);
        const position = list.findIndex((article) => article.id === id);
        const start = await articleStart(documentId, list[position], blocks);
        if (!isCurrent()) return;
        if (position !== -1) source.position = position;
        source.blocks = blocks;
        source.title = item.label;
        currentChapterBlocks = blocks;
        currentChapterCanonicalBlocks = blocks;
        currentDocumentMeta = {
            documentId, name: item.label, size: 0, format: 'article',
            progressRevision: (currentDocumentMeta?.progressRevision || 0) + 1,
            openGeneration: documentOpenGeneration,
        };
        await sendToPlayer(blocks, item.label, blocks[0].content.slice(0, 100), start.blockIndex,
            requestId, null, true, item.href,
            { keepOutOfStorage: true, reportsEnd: true, startSentence: start.sentenceIndex });
    } catch (error) {
        if (!isCurrent()) return;
        chapterErrorMsg.textContent = `Cannot read "${item.label}": ` + String(error.message || error);
        chapterErrorMsg.hidden = false;
        await articleFailed(item);
    }
}

/** Store the outcome of the current article, and go on if that was chosen. */
async function leaveArticle(item, status, mayContinue) {
    const source = textDocument;
    const requestId = chapterRequestId;
    const id = articleId(item);
    const settings = await ReadLater.readSettings(browser.storage.local);
    const list = await ReadLater.setStatus(browser.storage.local, id, status);
    const isCurrent = () => source === textDocument && requestId === chapterRequestId;
    if (isCurrent() && !readerPausedForPicker && mayContinue(settings)) {
        const next = ReadLater.nextQueued(list, id, source.position);
        if (next) {
            currentToc = articleToc(list, item);
            renderChapterList(currentToc, { autoActivate: false });
            activateChapter(currentToc.find(({ href }) => href === articleHref(next.id)));
            return true;
        }
    }
    return !isCurrent();
}

async function articleEnded(item, revision) {
    textDocument.failuresInARow = 0;
    // A finished article starts from the top again.
    void clearCurrentDocumentProgress();
    let hasLeft = false;
    try {
        hasLeft = await leaveArticle(item, 'done', (settings) => settings.continueToNext);
    } catch (error) {
        console.warn('Cannot update the reading list', error);
    }
    if (hasLeft) return;
    playerFrame.contentWindow.postMessage(
        { type: 'KOKORO_READER_LAST_CHAPTER', revision }, window.location.origin);
}

async function articleFailed(item) {
    const failures = ++textDocument.failuresInARow;
    try {
        await leaveArticle(item, 'failed', (settings) => (
            settings.onFailure === 'skip' && failures < MAX_FAILURES_IN_A_ROW));
    } catch (error) {
        console.warn('Cannot update the reading list', error);
    }
}

const readLaterPanel = setUpReadLaterPanel({
    play: (id) => { void playArticle(id); },
});

browser.storage.onChanged?.addListener((changes, area) => {
    const change = area === 'local' && changes[ReadLater.LIST_KEY];
    if (!change) return;
    const list = change.newValue || [];
    readLaterPanel?.render(list);
    if (!textDocument?.isReadingList || !currentActiveItem) return;
    const id = articleId(currentActiveItem);
    const position = list.findIndex((article) => article.id === id);
    if (position !== -1) {
        textDocument.position = position;
    } else {
        // Removed while it plays: its place is after what is left of those above it.
        const left = new Set(list.map((article) => article.id));
        textDocument.position = (change.oldValue || []).slice(0, textDocument.position)
            .filter((article) => left.has(article.id)).length;
        // It plays on, but its position is not saved again.
        const documentId = documentIdFromDigest(id);
        if (currentDocumentMeta?.documentId === documentId) {
            clearProgressSaveTimer();
            currentDocumentMeta = null;
            void removeStoredProgress(documentId); // after a save that is under way
        }
    }
    const toc = articleToc(list, currentActiveItem);
    if (toc.length === currentToc.length && toc.every((item, i) => item === currentToc[i])) return;
    currentToc = toc;
    renderChapterList(currentToc, { autoActivate: false });
    selectActiveChapter(currentActiveItem);
    updateNavButtons();
});

async function loadPdfDocument(file, requestId) {
    if (Number.isFinite(file.size) && file.size > MAX_PDF_DOCUMENT_BYTES) {
        throw new Error('PDF files larger than 32 MiB are not supported');
    }
    loadingStatus.textContent = 'Loading PDF...';
    const bytes = await readDocumentBuffer(file);
    if (requestId !== fileRequestId) return;
    const identityGeneration = ++documentIdentityGeneration;
    const priorProgressRevision = currentDocumentMeta?.progressRevision || 0;
    const identityPromise = hashDocumentIdentity(
        file, 'pdf', bytes, identityGeneration).catch((error) => {
        console.warn('Cannot hash document for reader progress', error);
        return null;
    });
    const pdfjs = await ensurePdfjs();
    if (requestId !== fileRequestId) return;
    const cMapUrl = typeof browser?.runtime?.getURL === 'function'
        ? browser.runtime.getURL('cmaps/')
        : 'cmaps/';
    // Own the loading task immediately so Cancel / replacement can destroy the
    // worker before open() settles.
    const session = createPdfLoadingSession(bytes, pdfjs, {
        cMapUrl,
        cMapPacked: true,
    });
    pendingPdfSession = session;
    let committed = false;
    try {
        await session.open();
        if (requestId !== fileRequestId) return;
        const charBudget = createPdfDocumentCharBudget();
        const probe = await assertPdfHasExtractableText(session.pdf, {
            isCurrent: () => requestId === fileRequestId && !session._destroyed,
            charBudget,
            attachStreamReader: (reader) => session.attachStreamReader(reader),
        });
        if (requestId !== fileRequestId) return;
        const toc = buildPdfPageToc(session.pdf.numPages, file.name);
        const identity = await identityPromise;
        if (requestId !== fileRequestId) return;
        if (!commitOrSkipDocumentIdentity(
            identity, priorProgressRevision, identityGeneration)) return;

        const oldBook = book;
        const oldPdf = pdfDocument;
        chapterRequestId++;
        book = null;
        textDocument = null;
        pdfDocument = session;
        pdfDocument.title = file.name;
        pdfDocument.pageCount = session.pdf.numPages;
        pdfDocument.firstTextHref = pdfPageHref(probe.firstTextPage);
        pdfDocument.charBudget = charBudget;
        deferredChapterEndRevision = null;
        if (oldBook) retiringBooks.add(oldBook);
        if (oldPdf) void disposePdfDocument(oldPdf);
        currentChapterBlocks = [];
        currentChapterCanonicalBlocks = [];
        currentActiveItem = null;
        currentToc = toc;
        resumeAutoplayForNewDocument();
        renderChapterList(toc, { autoActivate: false });
        committed = true;
        if (pendingPdfSession === session) pendingPdfSession = null;
        resetBookmarkProgressFence();
        await offerResumeOrStart();
        await refreshBookmarksPanel();
    } finally {
        if (pendingPdfSession === session) pendingPdfSession = null;
        if (!committed) await disposePdfDocument(session);
    }
}

async function startTextChapterLoad(title, forcedStartIndex = null,
    { resumeCandidate = null, bookmarkJump = null, startSentence = 0 } = {}) {
    const source = textDocument;
    const requestId = ++chapterRequestId;
    resetBookmarkProgressFence();
    chapterErrorMsg.hidden = true;
    chapterErrorMsg.textContent = '';
    if (!source) return;
    try {
        let startIndex = Number.isInteger(forcedStartIndex) ? forcedStartIndex : 0;
        let suppressAutoplay = Boolean(resumeCandidate) ||
            Number.isInteger(forcedStartIndex) || Boolean(bookmarkJump);
        if (resumeCandidate && forcedStartIndex === 0 && !bookmarkJump) {
            offerSavedPosition(resumeCandidate, source.blocks, flatToc[0]?.href);
        }
        if (bookmarkJump) {
            const playback = applyBookmarkJumpPlayback(bookmarkJump, source.blocks);
            startIndex = playback.startIndex;
            startSentence = playback.startSentence;
            suppressAutoplay = playback.suppressAutoplay;
        }
        await sendToPlayer(source.blocks, title || source.title,
            source.blocks.map(entry => entry.content).join(' ').slice(0, 100),
            startIndex, requestId, null, source.pasted, currentToc[0]?.href || 'document:0',
            { suppressAutoplay, keepOutOfStorage: source.pasted, startSentence });
    } catch (error) {
        if (source !== textDocument || requestId !== chapterRequestId) return;
        chapterErrorMsg.textContent = 'Failed to load document: ' + String(error.message || error);
        chapterErrorMsg.hidden = false;
        throw error;
    }
}

function resolvePdfPagePlaybackStart(blocks, forcedStartIndex,
    { resumeCandidate, bookmarkJump, startSentence = 0 }) {
    let startIndex = Number.isInteger(forcedStartIndex) ? forcedStartIndex : 0;
    let suppressAutoplay = Boolean(resumeCandidate) ||
        Number.isInteger(forcedStartIndex) || Boolean(bookmarkJump);
    if (resumeCandidate && forcedStartIndex === 0 && !bookmarkJump) {
        offerSavedPosition(
            resumeCandidate, blocks, pdfDocument?.firstTextHref || flatToc[0]?.href);
    }
    if (bookmarkJump) {
        const playback = applyBookmarkJumpPlayback(bookmarkJump, blocks);
        return playback;
    }
    return { startIndex, startSentence, suppressAutoplay };
}

/** Stop the chapter that plays, but let the next one start by itself (#377). */
function stopPlayerChapter() {
    try {
        playerFrame.contentWindow.postMessage('STOP_KOKORO_CHAPTER', window.location.origin);
    } catch {
        /* ignore */
    }
}

async function startPdfPageLoad(href, title, forcedStartIndex = null, options = {}) {
    const source = pdfDocument;
    const requestId = ++chapterRequestId;
    resetBookmarkProgressFence();
    chapterErrorMsg.hidden = true;
    chapterErrorMsg.textContent = '';
    if (!source?.pdf) return;
    const pageNumber = parsePdfPageHref(href);
    if (!pageNumber) {
        throw new Error('Invalid PDF page reference');
    }
    try {
        const blocks = await extractPdfPageBlocks(source.pdf, pageNumber, {
            isCurrent: () => source === pdfDocument && requestId === chapterRequestId
                && !source._destroyed,
            attachStreamReader: (reader) => {
                if (typeof source.attachStreamReader === 'function') {
                    source.attachStreamReader(reader);
                } else {
                    source.streamReader = reader || null;
                }
            },
        });
        if (source !== pdfDocument || requestId !== chapterRequestId) return;
        accountPdfPageChars(source.charBudget, pageNumber, blocks);
        currentChapterBlocks = blocks;
        currentChapterCanonicalBlocks = blocks;
        const playback = resolvePdfPagePlaybackStart(blocks, forcedStartIndex, options);
        await sendToPlayer(blocks, title || source.title,
            blocks.map((entry) => entry.content).join(' ').slice(0, 100),
            playback.startIndex, requestId, null, false, href,
            { suppressAutoplay: playback.suppressAutoplay, startSentence: playback.startSentence });
    } catch (error) {
        if (source !== pdfDocument || requestId !== chapterRequestId) return;
        // Blank / image-only pages are normal in mixed PDFs. Keep the sidebar
        // selection but stop the previous page and clear the player so TTS
        // cannot keep speaking under the new highlight.
        currentChapterBlocks = [];
        currentChapterCanonicalBlocks = [];
        stopPlayerChapter();
        try {
            await sendToPlayer([], title || source.title,
                'No extractable text', 0, requestId, null, false, href,
                { suppressAutoplay: true });
        } catch {
            /* ignore secondary publish failures */
        }
        // A newer page selection may have started while the empty publish
        // awaited storage — do not overwrite its success with this error.
        if (source !== pdfDocument || requestId !== chapterRequestId) return;
        chapterErrorMsg.textContent = 'Failed to load PDF page: ' +
            String(error.message || error);
        chapterErrorMsg.hidden = false;
        throw error;
    }
}

/** "Chapter 1<br/>The Beginning" has no space in its text content. */
function headingLabel(heading) {
    const copy = heading.cloneNode(true);
    copy.querySelectorAll('br').forEach(br => br.replaceWith(' '));
    return copy.textContent.trim();
}

/**
 * Scans the spine for sections not in the TOC and attempts to discover subchapters by parsing headings.
 */
async function getEnrichedToc(book, isCurrent = () => true) {
    const originalToc = book.navigation.toc;
    const spine = book.spine;

    // Map of href (no hash) -> label from original TOC
    const tocMap = new Map();
    const collectHrefs = (items) => {
        items.forEach(item => {
            if (item.href) {
                const base = item.href.split('#')[0];
                tocMap.set(base, item.label.trim());
            }
            const children = item.subitems || item.items || [];
            collectHrefs(children);
        });
    };
    collectHrefs(originalToc);

    const enriched = [];
    let currentMain = null;

    for (let i = 0; i < spine.length; i++) {
        if (!isCurrent()) return [];
        const section = spine.get(i);
        const href = section.href;

        try {
            const doc = await loadSection(section, book);
            if (!isCurrent()) return [];
            const headings = doc.querySelectorAll('h1, h2, h3');

            if (headings.length === 0) {
                if (tocMap.has(href)) {
                    const label = tocMap.get(href);
                    if (!enriched.some(e => e.label === label)) {
                        currentMain = { label, href, subitems: [] };
                        enriched.push(currentMain);
                    }
                }
                continue;
            }

            for (const h of headings) {
                const tagName = h.tagName.toLowerCase();
                const label = headingLabel(h);
                if (!label) continue;

                // Find best ID for this heading
                let foundId = h.id;

                // Check preceding element for anchor with ID (common in EPUB)
                if (!foundId && h.previousElementSibling && h.previousElementSibling.tagName.toLowerCase() === 'a' && h.previousElementSibling.id) {
                    foundId = h.previousElementSibling.id;
                }
                if (!foundId && h.previousElementSibling && h.previousElementSibling.tagName.toLowerCase() === 'div' && h.previousElementSibling.id && !h.previousElementSibling.textContent.trim()) {
                    foundId = h.previousElementSibling.id;
                }

                if (!foundId) {
                    foundId = h.querySelector('[id]')?.id;
                }

                if (!foundId) {
                    // Only climb up if we don't have a better option
                    let target = h.parentElement;
                    while (target && target !== doc.body && !target.id) {
                        target = target.parentElement;
                    }
                    if (target && target.id) {
                        // Only use parent ID if this heading is near the top of that container
                        // and no other heading has claimed it yet.
                        foundId = target.id;
                    }
                }

                const itemHref = foundId ? `${href}#${foundId}` : href;

                if (tagName === 'h1' || tagName === 'h2') {
                    currentMain = { label, href: itemHref, subitems: [] };
                    enriched.push(currentMain);
                } else if (tagName === 'h3' && currentMain) {
                    currentMain.subitems.push({ label, href: itemHref });
                }
            }
        } catch (e) {
            if (!isCurrent()) return [];
            console.warn("Failed to scan section", href, e);
            if (tocMap.has(href)) {
                const label = tocMap.get(href);
                if (!enriched.some(e => e.label === label)) {
                    currentMain = { label, href, subitems: [] };
                    enriched.push(currentMain);
                }
            }
        } finally {
            // TOC scanning visits every spine section. EPUB.js retains each
            // parsed document until Section.unload() is called.
            section.unload?.();
        }
    }

    return enriched.length > 0 ? enriched : originalToc;
}

// Buttons make both chapter selection and TOC expansion operable by keyboard
// without nesting interactive controls or requiring custom key handling.
function setChapterGroupExpanded(group, expanded) {
    group.classList.toggle('expanded', expanded);
    const toggle = group.firstElementChild?.querySelector('.chapter-toggle');
    if (toggle) {
        toggle.textContent = expanded ? '▼' : '▶';
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label',
            (expanded ? 'Collapse ' : 'Expand ') + (toggle.dataset.label || 'chapter group'));
    }
}

function selectActiveChapter(item) {
    currentActiveItem = item;
    let selected = null;
    chapterList.querySelectorAll('.playable-chapter').forEach((button, index) => {
        const active = flatToc[index] === item;
        button.classList.toggle('active', active);
        button.closest('.chapter-item')?.classList.toggle('active', active);
        if (active) {
            button.setAttribute('aria-current', 'true');
            selected = button;
        } else {
            button.removeAttribute('aria-current');
        }
    });
    return selected;
}

function renderChapterList(toc, options = {}) {
    const autoActivate = options.autoActivate !== false;
    const heading = document.getElementById('sidebarHeading');
    if (heading) heading.textContent = textDocument?.isReadingList ? 'Articles' : 'Chapters';
    chapterList.innerHTML = '';
    flatToc = [];
    let subListId = 0;

    const createItem = (item, level = 0) => {
        const playable = Boolean(item.href);
        if (playable) flatToc.push(item);
        const container = document.createElement('div');
        container.className = 'chapter-group';
        if (level > 0) container.classList.add('subchapter-list');

        const itemEl = document.createElement('div');
        itemEl.className = 'chapter-item';
        if (!playable) itemEl.classList.add('chapter-group-label');
        itemEl.style.paddingLeft = `${10 + (level * 20)}px`;

        const children = item.subitems || item.items || [];
        const hasChildren = children.length > 0;

        let subList;
        if (hasChildren) {
            subList = document.createElement('div');
            subList.className = 'sub-items';
            subList.id = `reader-subitems-${++subListId}`;

            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'chapter-toggle';
            toggle.dataset.label = (item.label || 'Untitled').trim();
            toggle.setAttribute('aria-controls', subList.id);
            itemEl.appendChild(toggle);
            toggle.addEventListener('click', () => {
                setChapterGroupExpanded(container, !container.classList.contains('expanded'));
            });
        } else if (level > 0) {
            const spacer = document.createElement('span');
            spacer.className = 'chapter-spacer';
            spacer.setAttribute('aria-hidden', 'true');
            itemEl.appendChild(spacer);
        }

        const label = document.createElement('span');
        label.className = 'chapter-label';
        label.textContent = (item.label || "Untitled").trim();

        if (playable) {
            const chapterButton = document.createElement('button');
            chapterButton.type = 'button';
            chapterButton.className = 'chapter-select playable-chapter';
            chapterButton.dataset.href = item.href;
            chapterButton.appendChild(label);
            chapterButton.addEventListener('click', () => {
                hideResumeBanner();
                activateChapter(item);
            });
            itemEl.appendChild(chapterButton);
        } else {
            itemEl.appendChild(label);
        }

        container.appendChild(itemEl);
        chapterList.appendChild(container);
        if (subList) setChapterGroupExpanded(container, false);

        if (subList) {
            children.forEach(sub => subList.appendChild(createItem(sub, level + 1)));
            container.appendChild(subList);
        }

        return container;
    };

    toc.forEach(item => createItem(item));
    // No chapter is active yet: keep Prev/Next disabled until activation below
    // sets currentActiveItem. Relying on a synthetic .click() alone can leave
    // Next disabled if the listener fails to run for a detached/replaced node.
    updateNavButtons();

    // Expand parent TOC groups of the selected chapter, including when
    // a non-linked group label contains the first playable chapter.
    const firstItem = chapterList.querySelector('.playable-chapter');
    if (autoActivate && firstItem && flatToc[0]) {
        // Activate through the same path as a user click, but call the
        // handler directly so first-chapter Prev/Next state cannot depend on
        // dispatching a DOM click against a just-mounted button.
        activateChapter(flatToc[0]);
        let group = firstItem.closest('.chapter-group');
        while (group && chapterList.contains(group)) {
            setChapterGroupExpanded(group, true);
            group = group.parentElement?.closest('.chapter-group');
        }
    } else if (firstItem) {
        let group = firstItem.closest('.chapter-group');
        while (group && chapterList.contains(group)) {
            setChapterGroupExpanded(group, true);
            group = group.parentElement?.closest('.chapter-group');
        }
    }
}

function activateChapter(item, continuePlaying = false, forcedStartIndex = null,
    options = {}) {
    if (!item?.href) return;
    selectActiveChapter(item);
    updateNavButtons();
    if (book) {
        startChapterLoad(item.href, item.label, continuePlaying, forcedStartIndex, options);
    } else if (pdfDocument) {
        activeTextChapterWrite = startPdfPageLoad(
            item.href, item.label, forcedStartIndex, options);
        void activeTextChapterWrite.catch(() => {});
    } else if (textDocument?.isReadingList) {
        activeTextChapterWrite = startArticleLoad(item);
    } else if (textDocument) {
        activeTextChapterWrite = startTextChapterLoad(
            item.label, forcedStartIndex, options);
        // The reader alert carries errors; avoid unhandled rejections.
        void activeTextChapterWrite.catch(() => {});
    }
}

// A part and its first chapter often share a target. Skip adjacent aliases,
// not different fragments or a later occurrence after another chapter.
function adjacentChapter(item, step) {
    const index = flatToc.indexOf(item);
    if (index < 0) return null;
    for (let i = index + step; i >= 0 && i < flatToc.length; i += step) {
        if (flatToc[i].href !== item.href) return flatToc[i];
    }
    return null;
}

// Register chapter navigation exactly once, not once per opened document.
function navigateChapter(step) {
    const next = adjacentChapter(currentActiveItem, step);
    if (next) {
        hideResumeBanner();
        activateChapter(next);
    }
}
prevChapterBtn.addEventListener('click', () => navigateChapter(-1));
nextChapterBtn.addEventListener('click', () => navigateChapter(1));

function updateNavButtons() {
    prevChapterBtn.disabled = !adjacentChapter(currentActiveItem, -1);
    nextChapterBtn.disabled = !adjacentChapter(currentActiveItem, 1);
    prevChapterBtn.setAttribute('aria-disabled', String(prevChapterBtn.disabled));
    nextChapterBtn.setAttribute('aria-disabled', String(nextChapterBtn.disabled));
}

/**
 * Keep a prior book's archive alive until async section work settles.
 * Used by chapter navigation and entire-document export collection (#197).
 */
function trackBookTask(source, task) {
    if (!source || !task) return task;
    let tasks = chapterTasks.get(source);
    if (!tasks) {
        tasks = new Set();
        chapterTasks.set(source, tasks);
    }
    tasks.add(task);
    // Swallow rejection on the tracking chain only so cleanup is not an
    // unhandled rejection; callers may still attach their own .catch().
    void Promise.resolve(task).catch(() => {}).finally(() => {
        tasks.delete(task);
        if (tasks.size === 0) chapterTasks.delete(source);
    });
    return task;
}

let chapterFailuresInARow = 0;

/**
 * Show a chapter that cannot be loaded as an empty one, so that the player is not
 * left with the chapter before it (#376). Reading on passes an empty chapter.
 */
async function chapterFailed(error, { title, href, requestId, source, continuePlaying }) {
    console.error('EPUB chapter could not be loaded:', error);
    chapterErrorMsg.textContent = `Failed to load chapter "${title || href}": ` + String(error.message || error);
    chapterErrorMsg.hidden = false;
    chapterFailuresInARow++;
    if (!continuePlaying) stopPlayerChapter();
    currentChapterBlocks = [];
    currentChapterCanonicalBlocks = [];
    await sendToPlayer([], title || 'Chapter', '', 0, requestId, source, continuePlaying, href,
        { suppressAutoplay: !continuePlaying || chapterFailuresInARow >= MAX_FAILURES_IN_A_ROW });
}

// A prior book may still have section.load() in progress when its successor
// is selected. Track chapter work so Book.destroy() waits for those readers.
function startChapterLoad(href, title, continuePlaying = false, forcedStartIndex = null,
    options = {}) {
    const source = book;
    // The file picker is hidden after successful EPUB loading; chapter errors
    // must be shown in the reader, not in the hidden file picker.
    if (!continuePlaying) chapterFailuresInARow = 0;
    // The message about a chapter that was passed stays beside the one after it.
    if (!chapterFailuresInARow) {
        chapterErrorMsg.hidden = true;
        chapterErrorMsg.textContent = '';
    }
    const task = loadEpubChapter(href, title, continuePlaying, forcedStartIndex, options);
    const requestId = chapterRequestId;
    const isCurrent = () => book === source && requestId === chapterRequestId;
    trackBookTask(source, task);
    void task.then(() => {
        if (isCurrent()) chapterFailuresInARow = 0;
    }, error => {
        if (isCurrent()) return chapterFailed(error, { title, href, requestId, source, continuePlaying });
    }).catch(error => console.warn('Cannot show the failed chapter as empty', error));
}

// EPUB.js 0.3.93 Archive.destroy() revokes the cache *keys* (EPUB paths),
// rather than the cached blob URL values. Explicitly release the real URLs
// before destroying a retired archive, without touching data: resources.
function disposeBook(sourceBook) {
    if (!sourceBook) return;
    const cache = sourceBook.archive?.urlCache;
    if (cache && typeof URL.revokeObjectURL === 'function') {
        for (const url of new Set(Object.values(cache))) {
            if (typeof url !== 'string' || !url.startsWith('blob:')) continue;
            try {
                URL.revokeObjectURL(url);
            } catch (error) {
                console.warn('Unable to revoke EPUB image URL', error);
            }
        }
    }
    sourceBook.destroy?.();
}

function releaseRetiredBooks() {
    for (const previous of retiringBooks) {
        retiringBooks.delete(previous);
        const tasks = [...(chapterTasks.get(previous) || [])];
        void Promise.allSettled(tasks).then(() => {
            try {
                disposeBook(previous);
            } catch (error) {
                console.warn('Unable to release previous EPUB archive', error);
            }
        });
    }
}

const hasXmlError = (root) => (root?.documentElement || root)?.localName === 'parsererror' ||
    !!root?.querySelector?.('parsererror');

/**
 * A browser gives a chapter that is not well-formed XML as its own error message
 * and the text before the mistake (#375). The HTML parser keeps all of the text.
 */
function parseDamagedSection(markup) {
    const html = markup
        .replace(/<!DOCTYPE[^>[]*\[[^\]]*\]\s*>/i, '')
        // HTML would take <title/> or <a id="x"/> for an open tag.
        .replace(/<([a-z][\w:-]*)(?=[\s/])([^<>]*)\/>/gi, '<$1$2></$1>');
    return new DOMParser().parseFromString(html, 'text/html').body;
}

async function loadSection(section, source) {
    const root = await section.load(source.load.bind(source));
    if (!hasXmlError(root)) return root;
    const markup = await source.archive.getText(source.resolve(section.url));
    if (!markup) throw new Error('Unable to read EPUB section ' + section.href);
    return parseDamagedSection(markup);
}

// Section.load() caches the DOM. Different overlapping chapter selections can
// share one Section, so unload it only after the last reader completes.
async function consumeSection(section, source, callback) {
    sectionUsers.set(section, (sectionUsers.get(section) || 0) + 1);
    try {
        const doc = await loadSection(section, source);
        return await callback(doc);
    } finally {
        const remaining = (sectionUsers.get(section) || 1) - 1;
        if (remaining > 0) sectionUsers.set(section, remaining);
        else {
            sectionUsers.delete(section);
            section.unload?.();
        }
    }
}

/** Collect TOC base hrefs (fragment-stripped) from a nested nav tree. */
function collectTocBaseHrefs(items, into = new Set()) {
    for (const item of items || []) {
        if (item.href) into.add(item.href.split('#')[0]);
        const children = item.subitems || item.items || [];
        collectTocBaseHrefs(children, into);
    }
    return into;
}

/** Spine sections from start through the next explicit TOC base file. */
function spineSectionsUntilNextToc(startSection, spine, tocHrefs) {
    const sectionsToLoad = [startSection];
    let nextIdx = startSection.index + 1;
    while (nextIdx < spine.length) {
        const nextSec = spine.get(nextIdx);
        if (tocHrefs.has(nextSec.href)) break;
        sectionsToLoad.push(nextSec);
        nextIdx++;
    }
    return sectionsToLoad;
}

/** Append blocks with the same continuation rules for playback and export. */
function appendMergedTextBlocks(mergedBlocks, blocks) {
    let separators = 0;
    for (const b of blocks) {
        if (b.type === 'text' && mergedBlocks.length > 0 &&
            mergedBlocks[mergedBlocks.length - 1].type === 'text') {
            const last = mergedBlocks[mergedBlocks.length - 1];
            const lastText = last.content.trim();
            const currText = b.content.trim();
            // A skip rule may leave out only one of them (#203). This must not depend
            // on the settings, or a change would move saved positions.
            const separate = (last.role || null) !== (b.role || null) ||
                isOnlyLinks(lastText) || isOnlyLinks(currText);
            if (lastText && currText && !separate) {
                const endsInNoPunct = !/[.!?!"”']$/.test(lastText);
                const startsLower = /^[a-z]/.test(currText);
                if (endsInNoPunct || startsLower) {
                    last.content += ' ' + b.content;
                    last.html += ' ' + b.html;
                    separators++;
                    if (b.ids && b.ids.length > 0) {
                        last.ids = [...new Set([...(last.ids || []), ...b.ids])];
                    }
                    continue;
                }
            }
        }
        mergedBlocks.push(b);
    }
    return separators;
}

/**
 * Load EPUB spine sections for one TOC chapter and merge text continuations.
 * Playback retains rendered section and image state for chapter navigation.
 * @returns {Promise<Array|null>} null when superseded or href missing
 */
async function loadEpubChapterMergedBlocks(href, {
    requestId = chapterRequestId,
    requestedBook = book,
    isCurrent = () => book === requestedBook && requestId === chapterRequestId,
} = {}) {
    if (!requestedBook || typeof href !== 'string' || !href) return null;
    const spine = requestedBook.spine;
    const [baseHref] = href.split('#');
    const startSection = spine.get(baseHref);
    if (!startSection) return null;

    // currentToc has the publisher's hrefs normalized to spine paths.
    const tocHrefs = collectTocBaseHrefs(currentToc);
    const sectionsToLoad = spineSectionsUntilNextToc(
        startSection, spine, tocHrefs);

    const allBlocks = [];
    for (const sec of sectionsToLoad) {
        const blocks = await consumeSection(sec, requestedBook, async doc => {
            if (!isCurrent()) return null;
            const body = doc.body ||
                (doc.documentElement ? doc.documentElement : doc);
            const result = await extractBlocks(sec, body, requestedBook);
            if (!isCurrent()) return null;
            return result;
        });
        if (!blocks) return null;
        allBlocks.push(...blocks);
    }

    const mergedBlocks = [];
    appendMergedTextBlocks(mergedBlocks, allBlocks);
    if (!isCurrent()) return null;
    return mergedBlocks;
}

async function loadEpubChapter(href, title, continuePlaying = false, forcedStartIndex = null,
    options = {}) {
    const requestId = ++chapterRequestId;
    resetBookmarkProgressFence();
    const requestedBook = book;
    if (!requestedBook) return;
    const [, fragment] = href.split('#');
    const mergedBlocks = await loadEpubChapterMergedBlocks(href, {
        requestId,
        requestedBook,
    });
    if (!mergedBlocks) return;

    if (requestId !== chapterRequestId || book !== requestedBook) return;
    currentChapterBlocks = mergedBlocks;
    // Fingerprint the full section set so continuous-reader truncation cannot
    // invalidate an otherwise valid saved position for the same file.
    currentChapterCanonicalBlocks = mergedBlocks;

    // baseHref and fragment are already defined at the start of the function
    let startIndex = 0;
    let startSentence = options.startSentence || 0;
    let suppressAutoplay = false;

    if (Number.isInteger(forcedStartIndex) && forcedStartIndex >= 0) {
        startIndex = Math.min(forcedStartIndex, Math.max(0, mergedBlocks.length - 1));
        suppressAutoplay = true;
    } else if (fragment) {
        const targetId = decodedChapterId(fragment);
        const idx = mergedBlocks.findIndex(b => b.ids && b.ids.includes(targetId));
        if (idx !== -1) {
            startIndex = idx;
            console.log("Found fragment at block index:", idx);
        } else {
            console.warn('Fragment not found in chapter:', fragment);
            // This is a fallback to the start of the chapter, not a successful
            // anchor navigation. Report it in the reader, not the hidden picker.
            chapterErrorMsg.textContent =
                'The requested chapter anchor could not be found. Playback starts at the chapter beginning.';
            chapterErrorMsg.hidden = false;
        }
    }

    if (options.resumeCandidate && !options.bookmarkJump) {
        if (offerSavedPosition(options.resumeCandidate, mergedBlocks, flatToc[0]?.href)) {
            startIndex = 0;
            suppressAutoplay = true;
        }
    }

    let playerHref = href;
    let playerTitle = title || 'Chapter';
    if (options.bookmarkJump) {
        const playback = applyBookmarkJumpPlayback(options.bookmarkJump, mergedBlocks);
        startIndex = playback.startIndex;
        startSentence = playback.startSentence;
        suppressAutoplay = playback.suppressAutoplay;
        // Remapped heading must update both href and title; initial progress
        // may lack heading IDs so updateActiveChapter cannot correct the label.
        if (playback.item?.href) playerHref = playback.item.href;
        if (playback.item?.label) playerTitle = playback.item.label;
        else if (playback.label) playerTitle = playback.label;
    }

    const fullText = mergedBlocks.map(b => b.content).join(' ');
    await sendToPlayer(mergedBlocks, playerTitle, fullText.substring(0, 100), startIndex,
        requestId, requestedBook, continuePlaying, playerHref, { suppressAutoplay, startSentence });
}

// --- Content Processing & Extraction ---

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const SVG_NON_RENDERED_TAGS = new Set(['defs', 'desc', 'metadata', 'symbol', 'title']);

function isNonSpeechEpubElement(node) {
    const tag = node.localName.toLowerCase();
    return ['script', 'style', 'noscript'].includes(tag) ||
        (node.namespaceURI === SVG_NAMESPACE && SVG_NON_RENDERED_TAGS.has(tag));
}

const EPUB_TEXT_TAGS = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote'];
/** Elements that start a new block. All others are a part of the sentence around them. */
const EPUB_BLOCK_TAGS = new Set([
    ...EPUB_TEXT_TAGS, 'address', 'article', 'aside', 'body', 'caption', 'center', 'dd', 'details', 'div', 'dl', 'dt',
    'figcaption', 'figure', 'footer', 'header', 'hgroup', 'hr', 'main', 'nav', 'ol', 'pre', 'section', 'summary',
    'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);
/** Their own text is a message for old readers, or not shown at all. */
const EPUB_FALLBACK_TAGS = new Set(['audio', 'canvas', 'iframe', 'object', 'svg', 'template', 'video']);
/** An object with structure is the text for readers without its widget, not a message. */
const isEpubFallback = (element) => EPUB_FALLBACK_TAGS.has(element.localName.toLowerCase()) &&
    !(element.localName.toLowerCase() === 'object' && element.querySelector('h1, h2, h3, h4, h5, h6, ul, ol, dl'));
const EPUB_NOT_INLINE = [...EPUB_BLOCK_TAGS, ...EPUB_FALLBACK_TAGS, 'img'].join(', ');

const isPageNumber = (element) => /(?:^|\s)(?:doc-)?pagebreak(?:\s|$)/.test(
    `${element.getAttribute('epub:type') || ''} ${element.getAttribute('role') || ''}`);

/** Text and inline elements directly in a container such as a div or a table cell. */
function isLooseEpubText(node) {
    if (node.nodeType !== Node.ELEMENT_NODE) return [Node.TEXT_NODE, Node.CDATA_SECTION_NODE].includes(node.nodeType);
    return !isNonSpeechEpubElement(node) && !isPageNumber(node) && node.namespaceURI !== SVG_NAMESPACE &&
        !node.matches(EPUB_NOT_INLINE) && !node.querySelector(EPUB_NOT_INLINE);
}

/** Puts a space between nested blocks: "<p>One.</p><p>Two.</p>" in a quote is not "One.Two.". */
function separateNestedBlocks(element) {
    let afterText = false;
    let atEdge = false;
    const visit = (node) => {
        if (node.nodeType === Node.TEXT_NODE && node.data) {
            if (afterText && atEdge && !/^\s/.test(node.data)) node.data = ' ' + node.data;
            afterText = !/\s$/.test(node.data);
            atEdge = false;
        } else if (node.nodeType === Node.ELEMENT_NODE && !isNonSpeechEpubElement(node)) {
            const isBlock = EPUB_BLOCK_TAGS.has(node.localName.toLowerCase());
            atEdge ||= isBlock;
            for (const child of node.childNodes) visit(child);
            atEdge ||= isBlock;
        }
    };
    visit(element);
}

/** Resolve EPUB archive image URLs into the chapter DOM for playback display. */
async function resolveDocumentImages(section, bodyElement, sourceBook) {
    if (!sourceBook || typeof bodyElement?.querySelectorAll !== 'function') return;
    const images = bodyElement.querySelectorAll('img');
    for (const img of images) {
        const src = img.getAttribute('src');
        if (!src) continue;
        try {
            // Dummy https base — only used to resolve relative EPUB image paths.
            const baseUrl = new URL(section.url || section.href, 'https://temp/').href;
            const absolutePath = new URL(src, baseUrl).pathname;
            img.src = await sourceBook.archive.createUrl(absolutePath);
        } catch (e) {
            console.warn('Failed to resolve image', src, e);
        }
    }
}

async function extractBlocks(section, bodyElement, sourceBook = book, {
    resolveImages = true,
} = {}) {
    if (!bodyElement) return [];

    // Reading systems do not show elements with the hidden attribute, such as
    // the landmarks and page-list of an EPUB 3 navigation document in the spine.
    // Leave them out before the text and its HTML are taken, so they are neither
    // shown in the player nor read. "until-found" content can still be revealed.
    // Empty marks keep their IDs and names, so links to them still reach the next block.
    const isHidden = (element) => element.hasAttribute('hidden') &&
        element.getAttribute('hidden').trim().toLowerCase() !== 'until-found';
    const hiddenMarks = (elements) => {
        const ownerDocument = bodyElement.ownerDocument || bodyElement;
        const ids = new Set();
        for (const node of elements) {
            if (node.id) ids.add(node.id);
            if (node.getAttribute('name')) ids.add(node.getAttribute('name'));
        }
        // One fragment, not one argument for each mark: a long hidden page-list
        // can have more IDs than a call takes.
        const marks = ownerDocument.createDocumentFragment();
        for (const id of ids) {
            const mark = ownerDocument.createElementNS(bodyElement.namespaceURI, 'span');
            mark.id = id;
            marks.append(mark);
        }
        return marks;
    };
    // The body itself, or its html element, can be hidden too.
    for (let node = bodyElement; node?.nodeType === Node.ELEMENT_NODE; node = node.parentElement) {
        if (isHidden(node)) {
            bodyElement.replaceChildren(hiddenMarks(bodyElement.querySelectorAll('[id], [name]')));
            break;
        }
    }
    for (const element of bodyElement.querySelectorAll('[hidden]')) {
        if (!bodyElement.contains(element) || !isHidden(element)) continue;
        element.replaceWith(hiddenMarks([element, ...element.querySelectorAll('[id], [name]')]));
    }

    // Sanitizing the block HTML later keeps role, but not epub:type.
    for (const link of bodyElement.querySelectorAll('a')) {
        if (/(?:^|\s)noteref(?:\s|$)/.test(link.getAttribute('epub:type') || '')) {
            link.setAttribute('role', 'doc-noteref');
        }
    }

    // Playback needs displayable image URLs. Entire-document audio export only
    // needs speakable text — skip archive.createUrl to avoid retaining blobs.
    if (resolveImages) {
        await resolveDocumentImages(section, bodyElement, sourceBook);
    }

    // Extract raw blocks
    const blocks = [];
    const usedIds = new Set();
    let pendingIds = [];

    /** asHtml: escaped, and with note marks still recognizable to skip rules. */
    function descendantSpeakableText(node, asHtml = false) {
        if (!node) return '';
        if (node.nodeType === Node.TEXT_NODE ||
            node.nodeType === Node.CDATA_SECTION_NODE) {
            const own = node.textContent || '';
            return asHtml ? escapePlainTextAsHtml(own) : own;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
            return '';
        }
        if (isNonSpeechEpubElement(node)) {
            return '';
        }
        // Not for the displayed chapter: saved positions depend on its content,
        // and processContent() separates the words there.
        if (!resolveImages && node.localName === 'br') return ' ';
        let text = '';
        for (const child of node.childNodes) {
            text += descendantSpeakableText(child, asHtml);
        }
        if (asHtml && isNoteMark(node)) {
            return '<sup role="doc-noteref">' + text + '</sup>';
        }
        return text;
    }

    function collectIds(elements) {
        for (const element of elements) {
            const id = element.id || element.getAttribute('name');
            if (id && !usedIds.has(id)) {
                pendingIds.push(id);
                usedIds.add(id);
            }
        }
    }

    function addTextBlock(type, container, nodes, content, html) {
        const entry = resolveImages ? { type, content, ids: [...pendingIds], html: html() } : { type, content };
        const noteMark = 'sup, [role="doc-noteref"]';
        if (!resolveImages && nodes.some((node) => node.nodeType === Node.ELEMENT_NODE &&
            ((node !== container && node.matches(noteMark)) || node.querySelector(noteMark)))) {
            entry.exportHtml = nodes.map((node) => descendantSpeakableText(node, true)).join('').trim();
        }
        const role = skipRoleForElement(container);
        if (role) entry.role = role;
        blocks.push(entry);
        pendingIds = []; // Reset after assigning to a block
    }

    /** Children of a container, with the text between its blocks as blocks of their own (#348). */
    function walkChildren(container) {
        if (container.namespaceURI !== SVG_NAMESPACE &&
            (isEpubFallback(container) || isPageNumber(container))) {
            collectIds(container.querySelectorAll('[id], [name]'));
            container.querySelectorAll('img, svg').forEach(walk);
            return;
        }
        let loose = [];
        const flush = () => {
            const content = loose.map((node) =>
                (node.localName === 'br' ? ' ' : descendantSpeakableText(node))).join('').trim();
            if (content) {
                addTextBlock('text', container, loose, content, () => loose.map((node) =>
                    node.outerHTML ?? escapePlainTextAsHtml(node.textContent)).join('').trim());
            }
            loose = [];
        };
        for (const node of container.childNodes) {
            const isElement = node.nodeType === Node.ELEMENT_NODE;
            if (isElement && isPageNumber(node) && !node.matches(EPUB_NOT_INLINE)) {
                // Often in the middle of a word, so the text goes on after it.
                collectIds([node, ...node.querySelectorAll('[id], [name]')]);
            } else if (container.namespaceURI !== SVG_NAMESPACE && isLooseEpubText(node)) {
                if (isElement) collectIds([node, ...node.querySelectorAll('[id], [name]')]);
                loose.push(node);
            } else if (isElement && !isNonSpeechEpubElement(node)) {
                flush();
                walk(node);
            }
        }
        flush();
    }

    function walk(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
            const tagName = node.localName.toLowerCase();
            if (isNonSpeechEpubElement(node)) return;
            const svgText = !resolveImages && node.namespaceURI === SVG_NAMESPACE &&
                tagName === 'text';

            // Collect ID if present and not yet used
            if (node.id && !usedIds.has(node.id)) {
                pendingIds.push(node.id);
                usedIds.add(node.id);
            }

            // Also collect 'name' attribute which is common in older EPUBs (especially from Word)
            const nameAttr = node.getAttribute('name');
            if (nameAttr && !usedIds.has(nameAttr)) {
                pendingIds.push(nameAttr);
                usedIds.add(nameAttr);
            }

            if (svgText || EPUB_TEXT_TAGS.includes(tagName)) {
                // Collect IDs/names from children too
                collectIds(node.querySelectorAll('[id], [name]'));
                separateNestedBlocks(node);
                const type = ['p', 'li', 'blockquote'].includes(tagName) ? 'text' : tagName;
                addTextBlock(type, node, [node], descendantSpeakableText(node).trim(), () => node.innerHTML);
            } else if (tagName === 'img') {
                if (resolveImages) {
                    blocks.push({ type: 'image', src: node.src, ids: [...pendingIds] });
                } else {
                    blocks.push({ type: 'image' });
                }
                pendingIds = [];
            } else {
                walkChildren(node);
            }
        }
    }
    walk(bodyElement);

    // Fallback for reader.js legacy: also provide a single 'id' property (the first one)
    blocks.forEach(b => {
        if (b.ids && b.ids.length > 0) {
            b.id = b.ids[0];
        } else {
            b.id = "";
        }
    });

    return blocks;
}

// --- Bi-directional Sync ---

window.addEventListener('message', (event) => {
    if (event.source !== playerFrame.contentWindow ||
        event.origin !== window.location.origin ||
        event.data?.type !== 'KOKORO_READING_PROGRESS') {
        return;
    }
    // Observable for packaged acceptance fencing: bumps even when the
    // revision guard rejects, so harnesses can wait for delivery.
    window.__kokoroReadingProgressHandled =
        (Number(window.__kokoroReadingProgressHandled) || 0) + 1;
    if (!shouldAcceptReadingProgress({
        messageRevision: event.data.revision,
        renderedChapterRevision,
        renderedChapterRequestId,
        chapterRequestId,
    })) {
        return;
    }
    const { blockIndex, sentenceIndex } = event.data;
    if (Number.isInteger(blockIndex) && blockIndex >= 0) {
        lastKnownBlockIndex = blockIndex;
        lastKnownSentenceIndex = sentenceIndex;
        bookmarkProgressRevision = event.data.revision;
        updateAddBookmarkEnabled();
    }
    updateActiveChapter(blockIndex);
    scheduleProgressSave(blockIndex, sentenceIndex);
});

addBookmarkButton?.addEventListener('click', () => {
    void addBookmarkAtCurrentPosition();
});

clearBookmarksButton?.addEventListener('click', () => {
    void clearAllBookmarksForDocument();
});

resumeReadingButton?.addEventListener('click', () => {
    const target = pendingResumeTarget;
    if (!target || !Number.isInteger(target.blockIndex)) return;
    const item = resumeHeading(target, currentChapterCanonicalBlocks);
    hideResumeBanner();
    if (!item) return;
    // Explicit Resume never autoplays — user presses Play in the overlay.
    activateChapter(item, false, target.blockIndex, { startSentence: target.sentenceIndex });
});

startOverReadingButton?.addEventListener('click', () => {
    void clearCurrentDocumentProgress();
    activateFirstPlayableChapter(false, 0);
});

clearReadingProgressButton?.addEventListener('click', () => {
    void clearCurrentDocumentProgress();
});

function updateActiveChapter(blockIndex) {
    if (!currentChapterBlocks || !currentChapterBlocks[blockIndex]) return;

    const block = currentChapterBlocks[blockIndex];
    if (!block.ids || block.ids.length === 0) return;

    // Fragment IDs are unique within an XHTML file, not across the EPUB.
    // A heading in b.xhtml#title must not activate a.xhtml#title.
    const playbackHref = renderedChapterRequestId === chapterRequestId
        ? renderedChapterHref : currentActiveItem?.href;
    const playbackBase = playbackHref?.split('#')[0];
    // Match headings listed next to the playing entry first, so that a file
    // the book returns to later does not jump back to its earlier entries.
    const playingItem = renderedChapterRequestId === chapterRequestId
        ? renderedChapterItem : currentActiveItem;
    const startsHere = (item) => {
        const [base, fragment] = item.href.split('#');
        // Use the same decoding as initial chapter selection. Otherwise
        // #caf%C3%A9 can navigate correctly but never update the sidebar
        // when playback reaches <h2 id="café">.
        return Boolean(fragment) && base === playbackBase &&
            block.ids.includes(decodedChapterId(fragment));
    };
    const bestMatch = adjacentSameFileEntries(flatToc, playingItem).find(startsHere) ||
        flatToc.find(startsHere);

    if (bestMatch && bestMatch.href !== currentActiveItem?.href) {
        // 1. Update Sidebar and announce the selected chapter.
        const activeItem = selectActiveChapter(bestMatch);
        if (activeItem) {
            activeItem.classList.add('active');
            // Ensure parent groups are expanded
            let parent = activeItem.parentElement;
            while (parent) {
                if (parent.classList.contains('chapter-group')) {
                    setChapterGroupExpanded(parent, true);
                }
                parent = parent.parentElement;
            }
            activeItem.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }

        // 2. Update Overlay Title
        if (playerFrame && playerFrame.contentWindow) {
            playerFrame.contentWindow.postMessage({
                type: 'UPDATE_TITLE',
                title: bestMatch.label
            }, '*');
        }
        updateNavButtons();
    }
}

/** Blocks at which a chapter list entry of this file starts, in order. */
function chapterStartBlocks(blocks, sourceHref) {
    const base = String(sourceHref || '').split('#')[0];
    const starts = flatToc.flatMap(({ href }) => {
        const [entryBase, fragment] = href.split('#');
        if (entryBase !== base || !fragment) return [];
        const id = decodedChapterId(fragment);
        return blocks.findIndex(block => block.ids?.includes(id));
    });
    return [...new Set(starts)].filter(index => index > 0).sort((a, b) => a - b);
}

async function sendToPlayer(content, title, textPreview, startIndex, requestId, requestedBook,
    continuePlaying = false, sourceHref = null, options = {}) {
    const settings = await browser.storage.sync.get([
        'voice', 'normalizationOptions', 'customPronunciations', 'apiUrl',
        'autoplayReader', 'continuousReader', 'ttsBackend', 'mediaPipeVariant',
        'mediaPipeVoice', 'onnxVoiceAsset', 'localVoice',
    ]);
    if (requestId !== chapterRequestId || requestedBook !== book) return;

    // The EPUB reader must follow the same privacy boundary as context-menu TTS:
    // local providers do not carry a server URL into the playback iframe.
    const { backend, apiUrl } = globalThis.KokoroTtsProviders.resolvePlaybackConnection(
        settings.ttsBackend, settings.apiUrl || 'http://127.0.0.1:8880/v1/');

    // In continuous mode, an XHTML file with multiple TOC anchors needs a
    // playback boundary at the next anchor. Other reader modes retain their
    // original complete-section content and progress matching behavior.
    let chapterContent = content;
    const chapterItem = currentActiveItem;
    let nextChapter = requestedBook && settings.continuousReader === true
        ? adjacentChapter(chapterItem, 1) : null;
    const [currentBase, currentFragment] = (sourceHref || '').split('#');
    const anchorIndex = (fragment) => {
        const id = decodedChapterId(fragment);
        return content.findIndex(b => b.ids?.includes(id));
    };
    let passedAnchor = currentFragment ? anchorIndex(currentFragment) : 0;
    while (currentBase && nextChapter) {
        const [nextBase, nextFragment] = nextChapter.href.split('#');
        if (currentBase !== nextBase || !nextFragment) break;
        const boundary = anchorIndex(nextFragment);
        if (boundary > startIndex) {
            chapterContent = content.slice(0, boundary);
            break;
        }
        // The book deliberately returns to an earlier part of this file.
        if (boundary !== -1 && boundary < passedAnchor) break;
        // A missing anchor, or one already passed by the starting block, would
        // only read the same text again.
        passedAnchor = Math.max(passedAnchor, boundary);
        nextChapter = adjacentChapter(nextChapter, 1);
    }
    if (requestedBook) currentChapterBlocks = chapterContent;
    const pendingBase = {
        pendingText: textPreview || 'Structured Content',
        pendingVoice: settings.voice,
        pendingApiUrl: apiUrl,
        pendingTtsBackend: backend,
        pendingMediaPipeVariant: settings.mediaPipeVariant || 'cpu',
        pendingLocalVoice: globalThis.KokoroLocalVoiceMixing.mediaPipeVoiceFromSettings(settings),
        pendingOnnxVoiceAsset: globalThis.KokoroLocalVoiceMixing.onnxVoiceAssetFromSettings(settings),
        pendingTitle: title || 'Document',
        pendingNormalizationOptions: settings.normalizationOptions,
        pendingCustomPronunciations: settings.customPronunciations,
        pendingSiteSettings: null, // A document has no website.
        pendingStartIndex: startIndex,
        pendingStartSentence: options.startSentence || 0,
        pendingChapterStarts: requestedBook
            ? chapterStartBlocks(chapterContent, sourceHref) : [],
        pendingAutoplay: options.suppressAutoplay
            ? false
            : (continuePlaying || settings.autoplayReader === true),
        pendingContinuousReader: Boolean(options.reportsEnd ||
            (requestedBook && settings.continuousReader === true)),
        pendingIsReadingList: options.reportsEnd === true,
        // Entire-document export is available for EPUB, text, and local-text PDFs.
        pendingDocumentExportAvailable: Boolean(book || textDocument || pdfDocument),
    };

    function shouldDuplicateFlatPendingContent(blocks) {
        try {
            const json = JSON.stringify(blocks);
            const bytes = typeof TextEncoder === 'function'
                ? new TextEncoder().encode(json).length
                : json.length;
            return bytes <= MAX_FLAT_PENDING_CONTENT_BYTES;
        } catch {
            return false;
        }
    }
    // Storage updates can finish out of order even when chapter extraction
    // completed in the desired order. Serialize writes; ignore stale requests
    // both before and after awaiting the operation.
    const operation = playerWriteTail.catch(() => {}).then(async () => {
        await initialPlayerCleanup;
        if (requestId !== chapterRequestId || requestedBook !== book) return;
        // The token travels in the same message as the chapter.
        // The iframe acknowledges it after rendering, never merely on postMessage.
        const revision = ++playerReloadRevision;
        const snapshot = {
            ...pendingBase,
            pendingContent: chapterContent,
            pendingAutoplay: pendingBase.pendingAutoplay && !readerPausedForPicker,
            pendingReaderReloadRevision: revision,
            pendingReaderSessionId: readerSessionId,
            pendingDocumentGeneration: documentOpenGeneration,
        };
        const flatPending = {
            ...pendingBase,
            pendingAutoplay: snapshot.pendingAutoplay,
            pendingReaderReloadRevision: revision,
            pendingReaderSessionId: readerSessionId,
        };
        // The browser acceptance scripts read flat pending*. The player does
        // not: it gets the complete chapter directly, so open reader tabs don't
        // share its quota and a storage failure must not stop playback.
        try {
            if (options.keepOutOfStorage) {
                await browser.storage.local.remove(['pendingText', 'pendingContent']);
                delete flatPending.pendingText;
            } else if (shouldDuplicateFlatPendingContent(chapterContent)) {
                flatPending.pendingContent = chapterContent;
            } else {
                // Never leave the previous chapter's text beside this title.
                await browser.storage.local.remove('pendingContent');
            }
            await browser.storage.local.set(flatPending);
        } catch (error) {
            console.warn('Cannot store a copy of the reader chapter', error);
        }
        if (requestId !== chapterRequestId || requestedBook !== book) return;
        lastPublishedReload = {
            revision, sourceBook: requestedBook, requestId,
            continuousReader: pendingBase.pendingContinuousReader,
            chapterHref: sourceHref, chapterItem, nextChapter,
            readerSessionId,
        };
        playerSnapshot = snapshot;
        postPlayerSnapshot();
    });
    playerWriteTail = operation.catch(() => {});
    return operation;
}

function continueAfterChapter(revision) {
    const isArticle = Boolean(textDocument?.isReadingList);
    if (!(book || isArticle) || !renderedChapterContinuous || readerPausedForPicker ||
        revision !== renderedChapterRevision ||
        renderedChapterRequestId !== chapterRequestId ||
        lastContinuedRevision === revision) {
        deferredChapterEndRevision = null;
        return;
    }
    // The reading list is in the picker, so the queue goes on behind it.
    if (!isArticle && filePickerOverlay.style.display !== 'none') {
        deferredChapterEndRevision = revision;
        return;
    }
    deferredChapterEndRevision = null;
    lastContinuedRevision = revision;
    if (isArticle) {
        void articleEnded(renderedChapterItem, revision);
        return;
    }
    // Sidebar progress may have moved since this chapter was published.
    if (!renderedNextChapter) {
        playerFrame.contentWindow.postMessage({
            type: 'KOKORO_READER_LAST_CHAPTER', revision,
        }, window.location.origin);
        return;
    }
    activateChapter(renderedNextChapter, true);
}

/** Active entire-document export collection fence (#197). */
let documentExportRequestId = null;
let documentExportGeneration = 0;
/** Serialize collectors so cancel+restart cannot overlap section loads. */
let documentExportTaskTail = Promise.resolve();
const DOCUMENT_EXPORT_SECTION_TIMEOUT_MS = 1000;

/** True while this collection still owns the active request slot. */
function documentExportRequestActive(generation, requestId) {
    return documentExportGeneration === generation &&
        documentExportRequestId === requestId;
}

function documentExportIsCurrent(generation, requestId, {
    exportBook = null,
    exportTextDocument = null,
    exportPdfDocument = null,
} = {}) {
    if (!documentExportRequestActive(generation, requestId)) {
        return false;
    }
    // Must stay on the ACK'd player source. A successor commit invalidates the
    // fence; chapterTasks still keeps the retiring archive until loads settle.
    if (exportBook) {
        return book === exportBook &&
            renderedChapterSourceBook === exportBook;
    }
    if (exportPdfDocument) {
        return pdfDocument === exportPdfDocument &&
            renderedPdfDocument === exportPdfDocument;
    }
    return exportTextDocument != null &&
        textDocument === exportTextDocument &&
        renderedTextDocument === exportTextDocument;
}

function cancelDocumentExportCollection(requestId = null) {
    if (requestId != null && documentExportRequestId !== requestId) return;
    documentExportRequestId = null;
    documentExportGeneration += 1;
}

/**
 * Finish an outstanding export request. Explicit cancel/supersede (request
 * slot cleared) stays silent — the overlay already aborted. Source invalidation
 * while the slot is still ours must send a terminal error so Save cannot hang
 * when a replacement chapter never reaches the player (#197).
 */
function settleDocumentExportResponse(
    generation, requestId, source, { ok, payload = null, error = null },
) {
    if (!documentExportRequestActive(generation, requestId)) return;
    if (!documentExportIsCurrent(generation, requestId, source)) {
        respondDocumentExport(requestId, {
            ok: false,
            error: 'Document is being replaced; wait for the new chapter to load',
        });
        return;
    }
    if (ok) {
        respondDocumentExport(requestId, {
            ok: true,
            title: payload.title,
            chapters: payload.chapters,
        });
        return;
    }
    respondDocumentExport(requestId, {
        ok: false,
        error: String(error?.message || error || 'Document export failed'),
    });
}

function throwIfDocumentExportCancelled(isCancelled, generation, requestId, source) {
    if (isCancelled() ||
        !documentExportIsCurrent(generation, requestId, source)) {
        throw new DOMException('Document export cancelled', 'AbortError');
    }
}

function textDocumentExportPayload(sourceDocument = textDocument) {
    const blocks = toTextOnlyExportBlocks(
        Array.isArray(sourceDocument?.blocks) ? sourceDocument.blocks : []);
    assertDocumentCollectionBudget(0, blocksSpeakableCharCount(blocks));
    return {
        title: sourceDocument.title || currentDocumentMeta?.name || 'Document',
        chapters: [{
            href: 'document',
            label: sourceDocument.title || 'Document',
            blocks,
        }],
    };
}

/** First-seen TOC base href → label (fragment anchors collapse to one chapter). */
function tocBaseLabelMapFromFlatToc(toc) {
    const tocBaseToLabel = new Map();
    for (const item of toc || []) {
        const base = String(item?.href || '').split('#')[0];
        if (!base || tocBaseToLabel.has(base)) continue;
        tocBaseToLabel.set(base, item.label || base);
    }
    return tocBaseToLabel;
}

function pushDocumentExportChapter(chapters, chapter) {
    const blocks = chapter?.blocks?.filter(block => block.type !== 'image');
    if (!blocks?.length) return;
    if (chapters.length >= DOCUMENT_EXPORT_LIMITS.MAX_CHAPTERS) {
        throw new RangeError(
            'Export exceeds the ' + DOCUMENT_EXPORT_LIMITS.MAX_CHAPTERS +
            '-chapter limit; export chapters individually');
    }
    chapters.push({ ...chapter, blocks });
}

function beginExportChapterAtToc(chapters, current, sectionHref, tocBaseToLabel) {
    pushDocumentExportChapter(chapters, current);
    return {
        href: sectionHref,
        label: tocBaseToLabel.get(sectionHref),
        blocks: [],
    };
}

function readExportSectionMarkup(entry, href) {
    // EPUB.js 0.3.93 can leave Archive.request() pending on a ZIP read error.
    // Read the same JSZip entry through a stream we can stop and discard.
    const stream = entry.internalStream('uint8array');
    const decoder = new TextDecoder();
    return new Promise((resolve, reject) => {
        let chunks = [];
        let bytes = 0;
        const stop = error => {
            if (!chunks) return;
            clearTimeout(timer);
            chunks = null;
            stream.pause();
            reject(error);
        };
        const timer = setTimeout(() => {
            stop(new Error('Document export timed out while reading section ' + href));
        }, DOCUMENT_EXPORT_SECTION_TIMEOUT_MS);
        stream.on('data', chunk => {
            if (!chunks) return;
            bytes += chunk.byteLength;
            if (bytes > MAX_EPUB_EXPORT_SECTION_BYTES) {
                stop(new RangeError('EPUB section ' + href +
                    ' exceeds the 8 MiB decompressed limit for audio export'));
                return;
            }
            chunks.push(decoder.decode(chunk, { stream: true }));
        })
            .on('error', stop)
            .on('end', () => {
                clearTimeout(timer);
                if (!chunks) return;
                chunks.push(decoder.decode());
                resolve(chunks.join(''));
                chunks = null;
            })
            .resume();
    });
}

function parseExportSectionMarkup(archive, markup, path, mediaType) {
    if (mediaType === 'image/svg+xml' || (!mediaType && /\.svg$/i.test(path))) {
        return new DOMParser().parseFromString(markup, 'image/svg+xml');
    }
    const type = (mediaType === 'application/xhtml+xml' && 'xhtml') ||
        (mediaType === 'text/html' && 'html') ||
        /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase();
    return archive.handleResponse(markup, type);
}

async function extractSectionBlocksForExport(
    section, exportBook, { isCancelled, generation, requestId, source },
) {
    const { archive, spine } = exportBook;
    const path = exportBook.resolve(section.url);
    const mediaType = spine.manifest?.[section.idref]?.type;
    if (mediaType?.startsWith('image/') && mediaType !== 'image/svg+xml') return [];
    const entry = archive.zip.file(decodeURIComponent(path.replace(/^\//, '')));
    if (!entry) throw new Error('File not found in the EPUB: ' + section.href);
    const markup = await readExportSectionMarkup(entry, section.href);
    throwIfDocumentExportCancelled(isCancelled, generation, requestId, source);
    const doc = parseExportSectionMarkup(archive, markup, path, mediaType);
    if (!doc?.documentElement) throw new Error('Unable to parse EPUB section ' + section.href);
    const root = hasXmlError(doc) ? parseDamagedSection(markup) : doc.body || doc.documentElement;
    // Export never mutates the playback section or allocates its image blobs.
    const blocks = await extractBlocks(
        section, root, exportBook, { resolveImages: false });
    return toTextOnlyExportBlocks(blocks, { preserveImageBoundaries: true });
}

/**
 * Walk applicable spine sections once for Entire-document export (#197).
 * Does not navigate the player or mutate pending* playback storage.
 */
async function collectEpubDocumentExportChapters({
    requestId,
    generation,
    isCancelled,
    exportBook,
    source,
}) {
    const spine = exportBook.spine;
    const tocBaseToLabel = tocBaseLabelMapFromFlatToc(flatToc);
    if (tocBaseToLabel.size === 0) {
        throw new Error('Document has no exportable chapters');
    }

    const chapters = [];
    let current = null;
    let rawChars = 0;
    const fence = { isCancelled, generation, requestId, source };

    for (let i = 0; i < spine.length; i++) {
        throwIfDocumentExportCancelled(
            isCancelled, generation, requestId, source);
        const section = spine.get(i);
        if (!section) continue;
        const sectionHref = section.href;
        // Start a new export chapter at TOC base files; continue non-TOC spine
        // under the current chapter. Readable linear spine before the first
        // TOC entry becomes a fallback "Front matter" chapter (#197).
        if (tocBaseToLabel.has(sectionHref)) {
            current = beginExportChapterAtToc(
                chapters, current, sectionHref, tocBaseToLabel);
        } else if (!current) {
            current = {
                href: sectionHref,
                label: 'Front matter',
                blocks: [],
            };
        }

        const blocks = await extractSectionBlocksForExport(
            section, exportBook, fence);
        throwIfDocumentExportCancelled(
            isCancelled, generation, requestId, source);
        rawChars = assertDocumentCollectionBudget(
            rawChars, blocksSpeakableCharCount(blocks));
        const separators = appendMergedTextBlocks(current.blocks, blocks);
        rawChars = assertDocumentCollectionBudget(rawChars, separators);
    }
    pushDocumentExportChapter(chapters, current);
    if (chapters.length === 0) {
        throw new RangeError('Document export found no readable chapter text');
    }
    return {
        title: currentDocumentMeta?.name || 'Document',
        chapters,
    };
}

/**
 * Collect ordered chapter blocks for Entire-document audio export (#197).
 * `exportBook` / `exportTextDocument` must be the ACK'd player source.
 */
async function collectDocumentExportChapters({
    requestId,
    generation,
    isCancelled = () => false,
    exportBook = null,
    exportTextDocument = null,
    exportPdfDocument = null,
} = {}) {
    const source = { exportBook, exportTextDocument, exportPdfDocument };
    if (exportTextDocument) {
        throwIfDocumentExportCancelled(
            isCancelled, generation, requestId, source);
        return textDocumentExportPayload(exportTextDocument);
    }
    if (exportPdfDocument?.pdf) {
        throwIfDocumentExportCancelled(
            isCancelled, generation, requestId, source);
        const chapters = [];
        const budget = createPdfDocumentCharBudget();
        let rawChars = 0;
        for (let pageNumber = 1; pageNumber <= exportPdfDocument.pageCount; pageNumber++) {
            throwIfDocumentExportCancelled(
                isCancelled, generation, requestId, source);
            let blocks;
            try {
                blocks = await extractPdfPageBlocks(exportPdfDocument.pdf, pageNumber, {
                    isCurrent: () => documentExportIsCurrent(generation, requestId, source) &&
                        !isCancelled() && !exportPdfDocument._destroyed,
                    attachStreamReader: (reader) => {
                        if (typeof exportPdfDocument.attachStreamReader === 'function') {
                            exportPdfDocument.attachStreamReader(reader);
                        } else {
                            exportPdfDocument.streamReader = reader || null;
                        }
                    },
                });
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                if (/no extractable text/i.test(String(error?.message || error))) {
                    continue;
                }
                throw error;
            }
            throwIfDocumentExportCancelled(
                isCancelled, generation, requestId, source);
            accountPdfPageChars(budget, pageNumber, blocks);
            rawChars = assertDocumentCollectionBudget(
                rawChars, blocksSpeakableCharCount(blocks));
            pushDocumentExportChapter(chapters, {
                href: pdfPageHref(pageNumber),
                label: flatToc[pageNumber - 1]?.label || ('Page ' + pageNumber),
                blocks,
            });
        }
        if (chapters.length === 0) {
            throw new RangeError('Document export found no readable chapter text');
        }
        return {
            title: exportPdfDocument.title || currentDocumentMeta?.name || 'Document',
            chapters,
        };
    }
    if (!exportBook) {
        throw new Error(
            'Entire-document export requires an open EPUB, text document, or PDF');
    }
    if (!Array.isArray(flatToc) || flatToc.length === 0) {
        throw new Error('Document has no exportable chapters');
    }
    return collectEpubDocumentExportChapters({
        requestId,
        generation,
        isCancelled,
        exportBook,
        source,
    });
}

function respondDocumentExport(requestId, payload) {
    playerFrame.contentWindow?.postMessage({
        type: 'KOKORO_EXPORT_DOCUMENT_RESPONSE',
        requestId,
        ...payload,
    }, window.location.origin);
}

function beginDocumentExportCollection(requestId, revision, sessionId) {
    // Bind to this reader's session + ACK'd revision. Reject when a successor
    // document is already committed but its first chapter has not yet reached
    // the iframe — otherwise collection would walk the new book's spine under
    // the old player's settings snapshot.
    if (sessionId !== readerSessionId) {
        respondDocumentExport(requestId, {
            ok: false,
            error: 'Document export is bound to a different reader tab',
        });
        return;
    }
    if (!Number.isSafeInteger(revision) ||
        revision !== renderedChapterRevision) {
        respondDocumentExport(requestId, {
            ok: false,
            error: 'Document export is out of date; reload the player chapter',
        });
        return;
    }
    const exportBook = renderedChapterSourceBook;
    const exportTextDocument = renderedTextDocument;
    const exportPdfDocument = renderedPdfDocument;
    if (exportBook) {
        if (book !== exportBook) {
            respondDocumentExport(requestId, {
                ok: false,
                error: 'Document is being replaced; wait for the new chapter to load',
            });
            return;
        }
    } else if (exportTextDocument) {
        if (textDocument !== exportTextDocument) {
            respondDocumentExport(requestId, {
                ok: false,
                error: 'Document is being replaced; wait for the new chapter to load',
            });
            return;
        }
    } else if (exportPdfDocument) {
        if (pdfDocument !== exportPdfDocument || exportPdfDocument._destroyed) {
            respondDocumentExport(requestId, {
                ok: false,
                error: 'Document is being replaced; wait for the new chapter to load',
            });
            return;
        }
    } else {
        respondDocumentExport(requestId, {
            ok: false,
            error: 'Entire-document export is not available for this file type yet',
        });
        return;
    }

    cancelDocumentExportCollection();
    documentExportRequestId = requestId;
    const generation = documentExportGeneration;
    const source = { exportBook, exportTextDocument, exportPdfDocument };
    // Explicit cancel/supersede only — source identity is checked separately so
    // a committed replacement still yields a terminal error to the overlay.
    const isCancelled = () =>
        !documentExportRequestActive(generation, requestId);
    // Serialize collectors until the previous read completes or is stopped.
    const task = documentExportTaskTail.catch(() => {}).then(async () => {
        if (!documentExportRequestActive(generation, requestId)) return;
        try {
            const payload = await collectDocumentExportChapters({
                requestId,
                generation,
                isCancelled,
                exportBook,
                exportTextDocument,
                exportPdfDocument,
            });
            settleDocumentExportResponse(
                generation, requestId, source, { ok: true, payload });
        } catch (error) {
            if (!documentExportRequestActive(generation, requestId) &&
                error?.name === 'AbortError') {
                return;
            }
            settleDocumentExportResponse(
                generation, requestId, source, { ok: false, error });
        }
    }).finally(() => {
        if (documentExportRequestId === requestId &&
            documentExportGeneration === generation) {
            documentExportRequestId = null;
        }
    });
    documentExportTaskTail = task.catch(() => {});
    // Keep a retiring EPUB archive alive until export section loads settle.
    trackBookTask(exportBook, task);
}

window.addEventListener('message', (event) => {
    // Entire-document export: overlay asks the reader for ordered chapter text
    // without switching the active player chapter (#197).
    if (event.source === playerFrame.contentWindow &&
        event.origin === window.location.origin &&
        event.data?.type === 'KOKORO_EXPORT_DOCUMENT_CANCEL' &&
        typeof event.data.requestId === 'string') {
        cancelDocumentExportCollection(event.data.requestId);
    }
    if (event.source === playerFrame.contentWindow &&
        event.origin === window.location.origin &&
        event.data?.type === 'KOKORO_EXPORT_DOCUMENT_REQUEST' &&
        typeof event.data.requestId === 'string') {
        beginDocumentExportCollection(
            event.data.requestId,
            event.data.revision,
            event.data.readerSessionId,
        );
    }
});

/** The player shows the last published chapter, so earlier books can go. */
function commitRenderedChapter() {
    const { sourceBook } = lastPublishedReload;
    if (lastPublishedReload.requestId === chapterRequestId) {
        renderedChapterRevision = lastPublishedReload.revision;
        renderedChapterRequestId = chapterRequestId;
        renderedChapterContinuous = lastPublishedReload.continuousReader;
        renderedChapterHref = lastPublishedReload.chapterHref;
        renderedChapterSourceBook = sourceBook;
        renderedTextDocument = sourceBook ? null : textDocument;
        renderedPdfDocument = sourceBook || textDocument ? null : pdfDocument;
        renderedChapterItem = lastPublishedReload.chapterItem;
        renderedNextChapter = lastPublishedReload.nextChapter;
    }
    lastPublishedReload = null;
    releaseRetiredBooks();
}

window.addEventListener('message', (event) => {
    // Accept a successful reload only from our own extension iframe and
    // only for the latest published chapter of the currently selected book.
    // Earlier acknowledgements must not free images still in use by the player.
    if (event.source === playerFrame.contentWindow &&
        event.data?.type === 'KOKORO_READER_RELOAD_READY' &&
        event.data.readerSessionId === readerSessionId &&
        lastPublishedReload?.revision === event.data.revision &&
        lastPublishedReload.sourceBook === book) {
        commitRenderedChapter();
    }
    // Only the current EPUB iframe can request continuity; preserve valid
    // completions while a replacement picker is open, then handle them on
    // Cancel. A successful replacement discards the previous completion.
    if (event.source === playerFrame.contentWindow &&
        event.origin === window.location.origin &&
        event.data?.type === 'KOKORO_READER_CHAPTER_ENDED') {
        continueAfterChapter(event.data.revision);
    }
    if (event.source === playerFrame.contentWindow &&
        event.origin === window.location.origin &&
        event.data?.type === 'KOKORO_READER_PLAYBACK_FAILED' && textDocument?.isReadingList &&
        event.data.revision === renderedChapterRevision &&
        renderedChapterRequestId === chapterRequestId) {
        void articleFailed(renderedChapterItem);
    }
    // Explicit Play after Close/Cancel resumes the existing document and
    // re-enables continuous handoff. Never clear the latch for an unknown
    // frame, a different chapter revision, or while the picker is visible.
    if (event.source === playerFrame.contentWindow &&
        event.origin === window.location.origin &&
        event.data?.type === 'KOKORO_READER_RESUMED' &&
        event.data.revision === renderedChapterRevision &&
        renderedChapterRequestId === chapterRequestId &&
        hasOpenDocument() && filePickerOverlay.style.display === 'none') {
        readerPausedForPicker = false;
        // Play without clicking Resume still counts as committing to the
        // current preview chapter — resume saving from here forward.
        hideResumeBanner();
    }
    // The reader owns its embedded player: Close returns to the document
    // picker without discarding the current book or leaving audio playing.
    // Ignore messages from other frames or unrelated page scripts.
    if (event.source === playerFrame.contentWindow &&
        event.origin === window.location.origin &&
        event.data === 'CLOSE_KOKORO_PLAYER') {
        readerPausedForPicker = true;
        deferredChapterEndRevision = null;
        playerFrame.contentWindow.postMessage('PAUSE_KOKORO_PLAYER', window.location.origin);
        openDocumentPicker();
    }
});

