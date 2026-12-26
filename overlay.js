import { pauseAfterBlock, pauseAfterSentence } from './sentence-pauses.js';
import { isEnglishVoice, processContent } from './text-processor.js';
import { findSkippedBlocks, normalizeSkipRules } from './skip-rules.js';
import { AudioManager, AUDIO_SETTINGS_KEYS, fingerprintAudioSettings } from './audio-manager.js';
import {
    EXPORT_LIMITS,
    EXPORT_SCOPE,
    currentChapterRange,
    flattenDocumentExportSentences,
    assertExportBounds,
    listAvailableScopes,
    runScopedAudioExport,
    wavFromServerPcm,
} from './audio-export.js';
import { canEncodeOpus } from './ogg-opus.js';
import { createVolumeControl, normalizeVolume } from './louder-audio.js';
import { createWordHighlight } from './word-highlight.js';
import { createSleepTimer, formatRemaining } from './sleep-timer.js';
import { createReadingPace, describeTimeLeft } from './time-left.js';
import { createMediaControls } from './media-controls.js';
import { createActivePlayer } from './active-player.js';
import {
    firstReadingId, goToPage, movedSession, moveToPage, moveToWindow, takeReading, windowSessionId,
} from './player-window.js';

const statusEl = document.getElementById('status');
const skipNoticeEl = document.getElementById('skipNotice');
const skipRuleNoticeEl = document.getElementById('skipRuleNotice');
const skipRuleTextEl = document.getElementById('skipRuleText');
const skipRuleToggle = document.getElementById('skipRuleToggle');
const audioEl = document.getElementById('audio');
const titleEl = document.getElementById('pageTitle');
const backendBadgeEl = document.getElementById('backendBadge');
const textDisplay = document.getElementById('text-display');
const seekBackBtn = document.getElementById('seekBack');
const seekFwdBtn = document.getElementById('seekFwd');
const speedSelect = document.getElementById('speed');
const volumeSlider = document.getElementById('volumeControl');
const retryBtn = document.getElementById('retry');
const closeBtn = document.getElementById('close');
const collapseBtn = document.getElementById('collapse');
const moveToWindowBtn = document.getElementById('moveToWindow'); // and back into the page
const goToPageBtn = document.getElementById('goToPage');
const dragHandle = document.getElementById('dragHandle');
const spinnerEl = document.getElementById('loadingSpinner');
const saveAudioBtn = document.getElementById('saveAudio');
const exportScopeSelect = document.getElementById('exportScope');
const cancelExportBtn = document.getElementById('cancelExport');
const exportProgressEl = document.getElementById('exportProgress');
const exportProgressFill = document.getElementById('exportProgressFill');
const exportProgressLabel = document.getElementById('exportProgressLabel');

let sentences = [];
let currentIndex = 0;
let activeTtsBackend = null;
let navigationRequestId = 0; // ignores obsolete results even when an index is revisited
let initializationRequestId = 0; // ignores stale asynchronous EPUB reloads
let readerPauseRequested = false; // Close persists across asynchronous reader reloads
let autoScrollChangeRevision = 0; // a late reload must not undo a live toggle
let highlightOnPageChangeRevision = 0; // independent of auto-scroll (#199)
let continuousReaderEnabled = false; // only true for an opted-in EPUB iframe
let activeReaderRevision = null; // which acknowledged chapter is playing
let readerSnapshot = null;
/** Reader-tab session from the iframe URL; null for ordinary webpage overlays. */
function boundReaderSessionId() {
    return new URLSearchParams(window.location.search).get('readerSessionId');
}
// Availability comes from the document reader's chapter snapshot.
let documentExportAvailable = false;
let chapterStarts = []; // blocks where further chapters of this EPUB file begin
let isPaused = false;
let arrivingClip = null; // see AudioManager.getPlayback()
let loadedIndex = null; // sentence whose clip is in audioEl.src
let loadingPosition = 0; // where the sentence that is not loaded yet has to start
let reachedEnd = false; // finished playing; Play repeats the last sentence
/** The skip rules left nothing from the chosen place on, so nothing was started. */
let nothingFromStart = false;
let awaitingNextChapter = false; // the reader was asked for the next chapter
let isLastChapter = false; // the reader answered that there is none
/** Document data this player loaded first; Retry must not read another tab's. */
let ownPlaybackData = null;
/** Where the player before this one stopped, until this one has gone on from there (#207). */
let handedOver = null;
/** Only in a window: the page that the reading came from, if it is known. */
let sourcePage = null;
let ignoreNextPause = false;
let overlayCollapsed = false;
let overlayDraggable = true;
let overlayHostSupportsChrome = false;
let activeDragPointerId = null;
let lastDragScreenX = 0;
let lastDragScreenY = 0;
let exportAbortController = null;
let exportInFlight = false;
/**
 * Browser-accepted export downloads still holding Blob URLs until terminal
 * onChanged — independent of exportInFlight so Cancel cannot unbounded-accumulate.
 */
let outstandingExportDownloads = 0;
/** Index currently awaited by an in-flight export fetch (not playback). */
let exportActiveIndex = null;
/** Generation + exact cache entry owned by the active export fetch. */
let exportFenceGeneration = null;
let exportOwnedEntry = null;
/** Provider/voice/endpoint snapshot captured with the loaded document. */
let sessionAudioSettings = null;

const audioManager = new AudioManager();
const playPauseBtn = document.getElementById('playPause');
const sleepSelect = document.getElementById('sleepTimer');
const sleepRemainingEl = document.getElementById('sleepRemaining');

const sleepTimer = createSleepTimer({
    onChange({ mode, remaining }) {
        if (sleepSelect) sleepSelect.value = mode;
        if (sleepRemainingEl) {
            sleepRemainingEl.textContent = remaining === null
                ? '' : formatRemaining(remaining) + ' left';
        }
    },
    onExpire() {
        if (isPaused || reachedEnd) return;
        pause();
        if (sleepRemainingEl) sleepRemainingEl.textContent = 'Paused by timer';
    },
});

const mediaControls = createMediaControls({
    play() {
        // A key press must not start audio behind the reader's file picker.
        if ((isPaused || reachedEnd) && !readerPauseRequested) playPauseBtn.click();
    },
    pause: stopFromMediaKey,
    stop: stopFromMediaKey,
    previoustrack: () => seekBackBtn.click(),
    nexttrack: () => seekFwdBtn.click(),
});

function stopFromMediaKey() {
    if (!isPaused && !reachedEnd) playPauseBtn.click();
}

// Opt-in live-acceptance probe only — never telemetry. Harness sets
// pendingAcceptanceProbe so Chromium long-form memory checks can read
// bounded cache sizes without CDP heap heuristics alone.
function syncAcceptanceProbe(enabled) {
    if (enabled !== true) {
        delete window.__kokoroAudioManagerStats;
        return;
    }
    window.__kokoroAudioManagerStats = () => ({
        cacheSize: audioManager.audioCache.size,
        objectUrlCount: audioManager.objectUrls.size,
        sentenceCount: audioManager.sentences.length,
        window: audioManager.cacheWindow
            ? { first: audioManager.cacheWindow.first, last: audioManager.cacheWindow.last }
            : null,
        generation: audioManager.generation,
    });
}

function hostPageTargetOrigin() {
    try {
        if (document.referrer) return new URL(document.referrer).origin;
    } catch (e) { }
    try {
        if (location.ancestorOrigins && location.ancestorOrigins.length > 0) {
            return location.ancestorOrigins[0];
        }
    } catch (e) { }
    // Host page origin is unknown for extension iframes on arbitrary sites;
    // fall back only when referrer/ancestorOrigins are unavailable.
    return '*';
}

function postToHostPage(data) {
    if (windowSessionId()) return; // this window has no host page
    window.parent.postMessage(data, hostPageTargetOrigin());
}

/** Origin-page spoken highlight (#199); independent of auto-scroll. */
function onOriginWebpage() {
    return new URLSearchParams(window.location.search).get('waitForData') !== 'true';
}

function clearOriginPageHighlight() {
    if (!onOriginWebpage()) return;
    postToHostPage({ action: 'KOKORO_CLEAR_PAGE_HIGHLIGHT' });
}

function syncOriginPageHighlight() {
    if (!onOriginWebpage()) return;
    // Gate on actual media playback, not only isPaused: enabling the setting
    // during in-flight getAudio must not paint before audio starts (#199).
    if (!window.kokoroHighlightOnPage || isPaused || audioEl.paused) {
        clearOriginPageHighlight();
        return;
    }
    const currentSentence = sentences[currentIndex];
    if (!currentSentence?.sourceText) {
        clearOriginPageHighlight();
        return;
    }
    postToHostPage({
        action: 'KOKORO_HIGHLIGHT_ON_PAGE',
        text: currentSentence.sourceText,
        blockText: currentSentence.sourceBlockText,
    });
}

function applyOverlayChromeState({ mode, collapsed, draggable } = {}) {
    const isFull = mode === 'full';
    overlayHostSupportsChrome = true;
    overlayCollapsed = !!collapsed;
    overlayDraggable = draggable !== false && !isFull;
    document.body.classList.add('has-host-overlay-state');
    document.body.classList.toggle('collapsed', overlayCollapsed);
    document.body.classList.toggle('mode-full', isFull);
    if (collapseBtn) {
        collapseBtn.setAttribute('aria-label', overlayCollapsed ? 'Expand player' : 'Collapse player');
        collapseBtn.setAttribute('title', overlayCollapsed ? 'Expand' : 'Collapse');
        collapseBtn.textContent = overlayCollapsed ? '+' : '–';
        collapseBtn.setAttribute('aria-expanded', overlayCollapsed ? 'false' : 'true');
    }
    if (dragHandle) {
        dragHandle.style.cursor = overlayDraggable ? 'grab' : 'default';
        dragHandle.setAttribute('aria-disabled', overlayDraggable ? 'false' : 'true');
    }
}

function endOverlayPointerDrag(pointerId) {
    if (activeDragPointerId === null || activeDragPointerId !== pointerId) return;
    if (dragHandle && typeof dragHandle.releasePointerCapture === 'function') {
        try {
            dragHandle.releasePointerCapture(pointerId);
        } catch (e) { /* already released */ }
    }
    activeDragPointerId = null;
    postToHostPage({ action: 'KOKORO_DRAG_END' });
}

/** Short label for the active TTS backend (#194). */
function backendDisplayName(backend) {
    if (backend === 'mediapipe') return 'MediaPipe';
    if (backend === 'onnx') return 'ONNX';
    if (backend === 'fastapi') return 'Server';
    return '';
}

function syncBackendBadge(backend) {
    activeTtsBackend = backend || null;
    if (!backendBadgeEl) return;
    const label = backendDisplayName(backend);
    if (!label) {
        backendBadgeEl.hidden = true;
        backendBadgeEl.textContent = '';
        return;
    }
    backendBadgeEl.hidden = false;
    backendBadgeEl.textContent = label;
}

function playbackErrorStatus(error) {
    const label = backendDisplayName(activeTtsBackend);
    if (isUnreadableText(error)) return ONNX_NOTHING_TO_READ;
    if (/not installed/.test(error.message) && browser.extension?.inIncognitoContext) {
        return PRIVATE_WINDOW_WITHOUT_MODEL;
    }
    if (label === 'MediaPipe' || label === 'ONNX') {
        return 'Error playing audio (' + label + '). Retry, or open Test TTS backends from the popup if the model is missing.';
    }
    if (label === 'Server') {
        return 'Error playing audio (Server). Retry, or check the API URL in the popup.';
    }
    return 'Error playing audio. Retry from the player controls.';
}

function syncPlayPauseLabel() {
    if (!playPauseBtn) return;
    const paused = playPauseBtn.textContent === 'Play';
    playPauseBtn.setAttribute('aria-label', paused ? 'Play playback' : 'Pause playback');
    mediaControls.setPaused(paused);
}

function isEditableKeyboardTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return !!target.isContentEditable;
}

// --- Event Listeners ---

// Initialize Compromise plugins
if (window.nlp) {
    if (window.compromiseDates) window.nlp.extend(window.compromiseDates);
    if (window.compromiseNumbers) window.nlp.extend(window.compromiseNumbers);
}

closeBtn.addEventListener('click', closePlayer);

function closePlayer() {
    activePlayer.stop();
    // Stop scoped export before the host hides/pauses the player. Already-
    // accepted browser downloads keep their leases until onChanged.
    abortActiveExport('session');
    if (windowSessionId()) window.close();
    else postToHostPage('CLOSE_KOKORO_PLAYER');
}

const activePlayer = createActivePlayer({
    onReplaced: () => { if (!isPaused) pause(); },
    onCommand(command) {
        if (command === 'NAV_NEXT') void navigate(currentIndex + 1);
        else if (command === 'NAV_PREV') void navigate(currentIndex - 1);
        else if (command === 'CLOSE' && onOriginWebpage()) closePlayer();
        else return false; // the document reader stays open
        return true;
    },
});

if (windowSessionId()) {
    // Close Overlay in this window means this player, also when another one is active.
    browser.runtime.onMessage.addListener(({ action }) => {
        if (action === 'CHECK_PLAYER_ACTIVE') return Promise.resolve({ active: true });
        if (action === 'REMOVE_PLAYER') closePlayer();
        return undefined;
    });
}

moveToWindowBtn.addEventListener('click', () => {
    void moveElsewhere();
});

goToPageBtn.addEventListener('click', async () => {
    goToPageBtn.disabled = true; // a second press must not open the page twice
    const found = await goToPage(sourcePage).catch(() => null);
    goToPageBtn.disabled = false;
    if (found) sourcePage = found;
    else statusEl.textContent = 'The page could not be opened.';
});

function showMoveButtons() {
    const isInWindow = Boolean(windowSessionId());
    goToPageBtn.hidden = !isInWindow || !sourcePage;
    moveToWindowBtn.hidden = isInWindow ? !sourcePage : !onOriginWebpage();
    if (!isInWindow) return;
    moveToWindowBtn.title = 'Move the player back into the page';
    moveToWindowBtn.setAttribute('aria-label', moveToWindowBtn.title);
}

const MOVE_FAILURES = {
    gone: 'The page is not open any more. "Go to page" opens it again.',
    busy: 'The page has another player. Close that one first.',
};

/** The current sentence by its block: with other skip settings its number changes (#378). */
function currentPlace() {
    const sentence = sentences[currentIndex];
    if (!sentence) return null;
    const { blockIndex, text } = sentence;
    return { blockIndex, text, sentence: currentIndex - sentences.findIndex(s => s.blockIndex === blockIndex) };
}

/**
 * From the page to a window, or back. Fall silent here first, so that two players are
 * never heard at once.
 */
async function moveElsewhere() {
    if (exportInFlight) {
        statusEl.textContent = 'Wait until the audio is saved, or cancel that first.';
        return;
    }
    const loadId = initializationRequestId;
    const session = {
        data: ownPlaybackData,
        place: currentPlace(),
        position: loadedIndex === currentIndex && !reachedEnd ? audioEl.currentTime : 0,
        isPlaying: !isPaused && !reachedEnd,
        speed: speedSelect.value,
        volume: volumeControl.volume,
        sleep: sleepTimer.current(),
        readingSkippedText,
        isActive: activePlayer.isActive(),
    };
    const isInWindow = Boolean(windowSessionId());
    moveToWindowBtn.disabled = true;
    navigationRequestId++; // a sentence that is still being generated must not start here
    pause();
    let result;
    try {
        result = await (isInWindow ? moveToPage(session, sourcePage) : moveToWindow(session));
    } catch (error) {
        console.warn('Cannot move the player', error);
    }
    moveToWindowBtn.disabled = false;
    if (loadId !== initializationRequestId) return; // the page has started another reading here
    if (result?.success) {
        if (isInWindow) window.close();
        else postToHostPage('CLOSE_KOKORO_PLAYER');
        return;
    }
    // Stay paused: starting again would at once replace this message.
    const failure = MOVE_FAILURES[result?.reason] ||
        (isInWindow ? 'The player could not move.' : 'The window did not open.');
    statusEl.textContent = failure + ' Press Play to go on here.';
}

if (collapseBtn) {
    collapseBtn.addEventListener('click', () => {
        postToHostPage({
            action: 'KOKORO_SET_COLLAPSED',
            collapsed: !overlayCollapsed
        });
    });
}

if (dragHandle) {
    // Keep the full pointer sequence in the iframe (explicit capture) so touch/pen
    // move/up/cancel are not stranded after the host disables iframe hit-testing.
    // Forward screen-space deltas so host geometry stays correct as the iframe moves.
    dragHandle.addEventListener('pointerdown', (event) => {
        if (!overlayHostSupportsChrome || !overlayDraggable) return;
        if (event.button !== undefined && event.button !== 0) return;
        const interactive = event.target.closest(
            'button, a, input, select, textarea, option, label, [role="button"], [role="slider"], [role="link"]'
        );
        if (interactive && interactive !== dragHandle) return;
        event.preventDefault();
        activeDragPointerId = event.pointerId;
        lastDragScreenX = event.screenX;
        lastDragScreenY = event.screenY;
        if (typeof dragHandle.setPointerCapture === 'function') {
            try {
                dragHandle.setPointerCapture(event.pointerId);
            } catch (e) { /* capture unsupported */ }
        }
        postToHostPage({ action: 'KOKORO_DRAG_START' });
    });

    dragHandle.addEventListener('pointermove', (event) => {
        if (activeDragPointerId === null || event.pointerId !== activeDragPointerId) return;
        const dx = event.screenX - lastDragScreenX;
        const dy = event.screenY - lastDragScreenY;
        lastDragScreenX = event.screenX;
        lastDragScreenY = event.screenY;
        if (dx === 0 && dy === 0) return;
        postToHostPage({
            action: 'KOKORO_DRAG_MOVE',
            dx,
            dy
        });
    });

    dragHandle.addEventListener('pointerup', (event) => {
        endOverlayPointerDrag(event.pointerId);
    });

    dragHandle.addEventListener('pointercancel', (event) => {
        endOverlayPointerDrag(event.pointerId);
    });

    dragHandle.addEventListener('lostpointercapture', (event) => {
        if (activeDragPointerId !== null && event.pointerId === activeDragPointerId) {
            activeDragPointerId = null;
            postToHostPage({ action: 'KOKORO_DRAG_END' });
        }
    });
}

/**
 * Ask the browser to stop an accepted download so its Blob URL can settle.
 * Failures are ignored — the onChanged listener still owns terminal release.
 */
function requestBrowserDownloadCancel(downloadId) {
    if (downloadId == null || typeof browser.downloads.cancel !== 'function') {
        return;
    }
    try {
        const pending = browser.downloads.cancel(downloadId);
        if (pending && typeof pending.catch === 'function') {
            pending.catch(() => {});
        }
    } catch {
        // ignore
    }
}

/** Without a folder, the browser asks where to save the file. */
function downloadRequest(filename, folder) {
    return folder
        ? { filename: folder + '/' + filename, saveAs: false }
        : { filename, saveAs: true };
}

// Keep the download Blob URL leased until the browser reports a terminal
// download state. downloads.download() resolves when the download starts, not
// when the browser finishes reading the blob URL.
/**
 * Start a browser download and release the lease on terminal state.
 * With `folder`, the file goes into that folder of the browser's downloads
 * without a Save As window; the browser gives no way to ask once for many files.
 * When `awaitTerminal` is true (export), the promise settles on
 * complete/interrupted — or immediately with AbortError if `signal` aborts.
 * Abort unblocks the export UI but keeps the Blob URL leased until the
 * browser reports a terminal download state (already-started Save As).
 * Abort also requests downloads.cancel so stalled Save As can reach terminal.
 */
async function downloadPinnedSentence(url, filename, release, {
    awaitTerminal = false,
    signal = null,
    folder = '',
} = {}) {
    const request = { url, ...downloadRequest(filename, folder) };
    const events = browser.downloads.onChanged;
    if (!events?.addListener || !events?.removeListener) {
        // Older/mocked browser API: release at the only available completion
        // signal. Chrome and Firefox support downloads.onChanged normally.
        try {
            if (signal?.aborted) {
                throw new DOMException('Audio export cancelled', 'AbortError');
            }
            return await browser.downloads.download(request);
        } finally {
            release();
        }
    }
    let downloadId = null;
    let finished = false;
    let exportAborted = false;
    const earlyTerminals = new Map();
    return new Promise((resolve, reject) => {
        const detachAbort = () => {
            signal?.removeEventListener('abort', onAbort);
        };
        const finish = (state) => {
            if (finished) return;
            finished = true;
            detachAbort();
            events.removeListener(onChanged);
            release();
            // Export already settled via AbortError — only reclaim the lease.
            if (exportAborted) return;
            if (state === 'interrupted') {
                reject(new Error('Download interrupted'));
                return;
            }
            resolve(downloadId);
        };
        const onAbort = () => {
            if (finished || exportAborted) return;
            exportAborted = true;
            // Keep onChanged + release until the browser finishes reading the
            // blob; only unblock the export orchestration. Request cancel so a
            // stalled Save As can reach terminal and free the lease.
            detachAbort();
            requestBrowserDownloadCancel(downloadId);
            reject(new DOMException('Audio export cancelled', 'AbortError'));
        };
        const onChanged = delta => {
            const state = delta.state?.current;
            if (state !== 'complete' && state !== 'interrupted') return;
            if (downloadId === null) earlyTerminals.set(delta.id, state);
            else if (delta.id === downloadId) finish(state);
        };
        if (signal?.aborted) {
            // Cancelled before the browser accepted the download — release now.
            release();
            reject(new DOMException('Audio export cancelled', 'AbortError'));
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        events.addListener(onChanged);
        void browser.downloads.download(request).then((id) => {
            downloadId = id;
            if (exportAborted) {
                requestBrowserDownloadCancel(downloadId);
            }
            if (earlyTerminals.has(downloadId)) {
                finish(earlyTerminals.get(downloadId));
                return;
            }
            if (!awaitTerminal && !exportAborted) {
                // Single-shot Save: resolve when the browser accepts the download;
                // lease still releases on the later terminal onChanged event.
                resolve(downloadId);
            }
        }, (error) => {
            if (finished) return;
            finished = true;
            detachAbort();
            events.removeListener(onChanged);
            release();
            if (exportAborted) return;
            reject(error);
        });
    });
}

/**
 * Firefox gives a player in a webpage no downloads API, so background.js saves
 * the file for it. Same contract as downloadPinnedSentence with awaitTerminal.
 */
async function saveThroughBackground(blob, request, release, signal) {
    // Not randomUUID(): it is missing in a page without HTTPS.
    const id = [...crypto.getRandomValues(new Uint32Array(4))].join('-');
    const send = message => browser.runtime.sendMessage({ ...message, id });
    const cancel = () => void send({ action: 'CANCEL_SAVE_FILE' }).catch(() => {});
    const saved = send({ action: 'SAVE_FILE', blob, ...request })
        .then((result) => {
            if (result?.state !== 'complete') {
                throw new Error(result?.error || 'Download interrupted');
            }
        })
        .finally(release);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
        await awaitAbortable(saved, signal);
    } finally {
        signal?.removeEventListener('abort', cancel);
    }
}

function exportSourceKind() {
    // Reader iframe publishes chapter revisions; webpage overlays load one article.
    if (continuousReaderEnabled || activeReaderRevision !== null) {
        return 'reader-chapter';
    }
    return 'article';
}

const EXPORT_SCOPE_LABELS = Object.freeze({
    [EXPORT_SCOPE.SENTENCE]: 'Current sentence',
    [EXPORT_SCOPE.CHAPTER]: 'Current chapter',
    [EXPORT_SCOPE.ARTICLE]: 'Full article',
    [EXPORT_SCOPE.DOCUMENT]: 'Entire document',
});

/** Ending of an export choice that joins the audio of the server into one WAV file. */
const ONE_FILE = ':one-file';
/** Ending of an export choice that encodes the audio of any engine into one Opus file (#442). */
const SMALL_FILE = ':small-file';

/** One choice for the scope, or one for each format that the server has for it. */
function exportOptions(scope, hasFormats) {
    const option = (ending, format) => {
        const element = document.createElement('option');
        element.value = scope.id + ending;
        element.disabled = scope.available !== true;
        element.textContent = (EXPORT_SCOPE_LABELS[scope.id] || scope.id) + format;
        return element;
    };
    if (scope.id === EXPORT_SCOPE.SENTENCE) return [option('', '')];
    return [
        ...(hasFormats ? [option('', ' (MP3 files)'), option(ONE_FILE, ' (one WAV)')]
            : [option('', canEncodeOpus() ? ' (WAV)' : '')]),
        ...(canEncodeOpus() ? [option(SMALL_FILE, ' (small Opus file)')] : []),
    ];
}

function refreshExportScopeOptions() {
    if (!exportScopeSelect) return;
    const previous = exportScopeSelect.value || EXPORT_SCOPE.SENTENCE;
    const scopes = listAvailableScopes({
        sourceKind: exportSourceKind(),
        documentExportAvailable,
    });
    // The server gives MP3, which cannot be joined, or raw samples, which can (#412).
    const hasFormats = !!sessionAudioSettings &&
        resolveExportBackend(sessionAudioSettings) === 'fastapi';
    exportScopeSelect.replaceChildren(...scopes
        // Hide unavailable Entire-document for PDF rather than leaving a
        // disabled dead option in the Save Audio menu.
        .filter(scope => scope.id !== EXPORT_SCOPE.DOCUMENT || scope.available === true)
        .flatMap(scope => exportOptions(scope, hasFormats)));
    const available = [...exportScopeSelect.options].filter(option => !option.disabled)
        .map(option => option.value);
    exportScopeSelect.value = available.includes(previous)
        ? previous
        : (available[0] || EXPORT_SCOPE.SENTENCE);
}

/** What to save, and whether it becomes one WAV file of the server or one small file. */
function chosenExport() {
    const value = exportScopeSelect?.value || EXPORT_SCOPE.SENTENCE;
    const [scope] = value.split(':');
    return { scope, isOneFile: value.endsWith(ONE_FILE), isSmallFile: value.endsWith(SMALL_FILE) };
}

function maxOutstandingExportDownloads() {
    const cap = EXPORT_LIMITS.MAX_OUTSTANDING_DOWNLOADS;
    return Number.isInteger(cap) && cap > 0 ? cap : 1;
}

function exportDownloadBudgetExhausted() {
    return outstandingExportDownloads >= maxOutstandingExportDownloads();
}

/**
 * Sync Save/Cancel UI from exportInFlight and the outstanding-download budget.
 * Cancel clears in-flight export, but Save stays blocked while prior Blob URL
 * leases still occupy the bounded outstanding-download budget.
 */
function setExportUiBusy(busy) {
    exportInFlight = busy;
    const budgetBlocked = exportDownloadBudgetExhausted();
    const saveBlocked = busy || budgetBlocked;
    if (saveAudioBtn) saveAudioBtn.disabled = saveBlocked;
    if (exportScopeSelect) exportScopeSelect.disabled = saveBlocked;
    if (cancelExportBtn) cancelExportBtn.hidden = !busy;
    if (exportProgressEl) exportProgressEl.hidden = !busy;
    if (!busy && exportProgressFill) exportProgressFill.style.width = '0%';
}

function acquireOutstandingExportDownload() {
    if (exportDownloadBudgetExhausted()) {
        throw new Error(
            'A previous export download is still finishing; try again shortly');
    }
    outstandingExportDownloads += 1;
    // Refresh Save enabled state while another export is not in flight.
    if (!exportInFlight) setExportUiBusy(false);
}

function releaseOutstandingExportDownload() {
    if (outstandingExportDownloads > 0) outstandingExportDownloads -= 1;
    if (!exportInFlight) setExportUiBusy(false);
}

function updateExportProgress(progress) {
    if (!progress) return;
    const total = Math.max(1, progress.total || 1);
    const completed = Math.max(0, progress.completed || 0);
    const pct = Math.min(100, Math.round((completed / total) * 100));
    if (exportProgressFill) exportProgressFill.style.width = pct + '%';
    if (exportProgressLabel) {
        exportProgressLabel.textContent = progress.message ||
            ('Export ' + completed + '/' + total);
    }
    if (progress.message) statusEl.textContent = progress.message;
}

async function bytesFromAudioUrl(url) {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error('Could not read generated audio for export');
    }
    const bytes = await response.arrayBuffer();
    let contentType = response.headers?.get?.('Content-Type') || '';
    if (!contentType && typeof url === 'string') {
        if (url.startsWith('data:audio/mpeg') || url.startsWith('data:audio/mp3')) {
            contentType = 'audio/mpeg';
        } else if (url.startsWith('data:audio/wav') || url.startsWith('blob:')) {
            contentType = 'audio/wav';
        }
    }
    return { bytes, contentType: contentType || 'application/octet-stream' };
}

async function downloadExportBlob(blob, filename, release, { signal = null, folder = '' } = {}) {
    // Independent Blob owns the bytes — drop the synthesis pin immediately so
    // Cancel/restart cannot retain source cache URLs for stalled Save As.
    try {
        release?.();
    } catch {
        // ignore
    }
    acquireOutstandingExportDownload();
    let slotHeld = true;
    const url = URL.createObjectURL(blob);
    let released = false;
    const releaseDownloadUrl = () => {
        if (released) return;
        released = true;
        try {
            URL.revokeObjectURL(url);
        } catch {
            // ignore
        }
        if (slotHeld) {
            slotHeld = false;
            releaseOutstandingExportDownload();
        }
    };
    try {
        // Wait for complete/interrupted so a failed part cannot report success
        // or start the next part. Export AbortSignal unblocks immediately while
        // the download Blob URL stays leased until the browser's terminal
        // onChanged (bounded by MAX_OUTSTANDING_DOWNLOADS).
        if (browser.downloads) {
            await downloadPinnedSentence(url, filename, releaseDownloadUrl, {
                awaitTerminal: true,
                signal,
                folder,
            });
        } else {
            await saveThroughBackground(blob, downloadRequest(filename, folder),
                releaseDownloadUrl, signal);
        }
    } catch (error) {
        // Abort: downloadPinnedSentence retains the Blob URL until terminal.
        if (error?.name !== 'AbortError') releaseDownloadUrl();
        throw error;
    }
}

/**
 * Race a promise against an AbortSignal so export cancel unblocks immediately
 * even when synthesis (local WASM / FastAPI) stays unresolved.
 */
function awaitAbortable(promise, signal) {
    if (signal?.aborted) {
        return Promise.reject(
            new DOMException('Audio export cancelled', 'AbortError'));
    }
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            cleanup();
            reject(new DOMException('Audio export cancelled', 'AbortError'));
        };
        const cleanup = () => {
            signal.removeEventListener('abort', onAbort);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            (value) => { cleanup(); resolve(value); },
            (error) => { cleanup(); reject(error); },
        );
    });
}

/**
 * Cancel only the export's pending synthesis. Never evict playback's sentence,
 * a newer document generation, or a different request at the same index.
 * Propagates cancel to local inference / background HTTP when supported.
 */
function cancelInFlightExportSynthesis(index, {
    generation = exportFenceGeneration,
    entry = exportOwnedEntry,
} = {}) {
    // Require a known export-owned entry. Document export indices are not
    // playback cache keys — cancelling by index alone can evict a prefetch.
    if (entry == null) return;
    const cached = Number.isInteger(index)
        ? audioManager.audioCache?.get?.(index)
        : null;
    if (cached !== entry) {
        // Standalone exportAudioForText entry (Entire document) — cancel it
        // without touching the playback index cache.
        if (entry.pending) audioManager.cancelPendingSynthesis?.(entry);
        return;
    }
    if (!Number.isInteger(index) || index === currentIndex) return;
    // Obsolete cleanup must not mutate a replacement document's cache.
    if (generation != null && audioManager.generation !== generation) return;
    if (!cached?.pending) return;
    // Playback may be waiting for this sentence too by now.
    if (audioManager.cacheWindow && !audioManager.isOutsideWindow(index)) return;
    audioManager.cancelPendingSynthesis?.(cached);
    audioManager.evictAudio(index, cached);
}

function abortActiveExport(reason = 'session') {
    if (!exportAbortController) return;
    exportAbortController.abort();
    cancelInFlightExportSynthesis(exportActiveIndex);
    if (reason === 'session' && exportProgressLabel) {
        exportProgressLabel.textContent = 'Export cancelled (document changed)';
    }
}

function throwIfExportCancelled() {
    throw new DOMException('Audio export cancelled', 'AbortError');
}

/** True while generation, abort signal, and settings snapshot still match. */
function isExportSessionLive(controller, exportGeneration, settingsSnapshot) {
    return audioManager.generation === exportGeneration &&
        !controller.signal.aborted &&
        sessionAudioSettings === settingsSnapshot;
}

/**
 * Pin + synthesize one sentence for export. Releases the pin on failure;
 * returns bytes + release lease on success for the orchestrator handoff.
 */
async function fetchPinnedExportAudioBytes(
    index, { controller, exportGeneration, settingsSnapshot },
) {
    if (!isExportSessionLive(controller, exportGeneration, settingsSnapshot)) {
        throwIfExportCancelled();
    }
    let release = null;
    exportActiveIndex = index;
    exportOwnedEntry = null;
    try {
        // Pin a settings-matched lease before awaiting synthesis
        // so prioritizeNavigation cannot evict this export index.
        release = audioManager.pinAudio(index, {
            settings: settingsSnapshot,
        });
        const playbackEntry = audioManager.audioCache?.get?.(index) ?? null;
        const audioPromise = audioManager.getAudio(index, {
            settings: settingsSnapshot,
            signal: controller.signal,
        });
        // Capture the exact request identity before any await. A request that
        // playback started stays playback's: cancelling the export only unpins it.
        const entry = audioManager.audioCache?.get?.(index) ?? null;
        exportOwnedEntry = entry === playbackEntry ? null : entry;
        // Unblock on export abort without waiting for hung synth.
        const audioUrl = await awaitAbortable(
            audioPromise, controller.signal);
        if (!isExportSessionLive(controller, exportGeneration, settingsSnapshot)) {
            cancelInFlightExportSynthesis(index, {
                generation: exportGeneration,
                entry: exportOwnedEntry,
            });
            throwIfExportCancelled();
        }
        if (!audioUrl) throw new Error('No generated audio to save');
        // Preserve the real MIME from the URL/response. Orchestrator
        // verifies MP3 magic / WAV headers — do not overwrite.
        const fetched = await bytesFromAudioUrl(audioUrl);
        if (!isExportSessionLive(controller, exportGeneration, settingsSnapshot)) {
            throwIfExportCancelled();
        }
        return {
            bytes: fetched.bytes,
            contentType: fetched.contentType,
            release,
        };
    } catch (error) {
        release?.();
        if (!isExportSessionLive(controller, exportGeneration, settingsSnapshot)) {
            cancelInFlightExportSynthesis(index, {
                generation: exportGeneration,
                entry: exportOwnedEntry,
            });
            throwIfExportCancelled();
        }
        throw error;
    } finally {
        if (exportActiveIndex === index) {
            exportActiveIndex = null;
            exportOwnedEntry = null;
        }
    }
}

function resolveExportBackend(settingsSnapshot) {
    return ['mediapipe', 'onnx', 'fastapi'].includes(
        settingsSnapshot.pendingTtsBackend)
        ? settingsSnapshot.pendingTtsBackend
        : 'fastapi';
}

/** A private window has its own storage, but shares the settings. */
const PRIVATE_WINDOW_WITHOUT_MODEL =
    "Voices on this device don't work here: a private window can't use the downloaded model. " +
    'Read this in a normal window, or choose the server in the popup.';

const ONNX_NOTHING_TO_READ =
    "The ONNX backend reads only English and can't read this text. " +
    'Choose another backend in the popup.';

/** ONNX is English-only: one sentence in another script would stop it. */
function processContentForBackend(blocks, segmenter, settingsSnapshot, chapterPlan = {}) {
    const backend = resolveExportBackend(settingsSnapshot);
    const voice = settingsSnapshot[backend === 'mediapipe' ? 'pendingLocalVoice' : 'pendingVoice'];
    return processContent(blocks, segmenter, {
        ...(backend === 'onnx' ? { latinOnly: true, keepWordHyphens: true, keepAccents: true }
            : { isEnglish: isEnglishVoice(voice), voice }),
        skipRules: activeSkipRules(), ...chapterPlan,
    });
}

/** What the popup says to skip, and whether this document is read in full anyway. */
let skipRules = normalizeSkipRules();
let readingSkippedText = false;

function activeSkipRules() {
    return readingSkippedText ? normalizeSkipRules() : skipRules;
}

const SKIP_LABELS = {
    code: ['code block', 'code blocks'],
    links: ['link', 'links'],
    citations: ['citation or footnote', 'citations and footnotes'],
    references: ['reference', 'references'],
    navigation: ['navigation text', 'navigation texts'],
};

function showSkipRuleNotice(skippedByRule) {
    const parts = Object.entries(skippedByRule)
        .map(([rule, count]) => `${count} ${SKIP_LABELS[rule][count === 1 ? 0 : 1]}`);
    skipRuleNoticeEl.hidden = parts.length === 0 && !readingSkippedText;
    skipRuleTextEl.textContent = readingSkippedText
        ? 'Reading everything in this document.' : `Not read aloud: ${parts.join(', ')}.`;
    skipRuleToggle.textContent = readingSkippedText ? 'Skip again' : 'Read them';
}

/** Process the same text again, with or without the rules, from the same place. */
function toggleSkippedText() {
    readingSkippedText = !readingSkippedText;
    const currentBlock = nothingFromStart ? null : sentences[currentIndex]?.blockIndex;
    ownPlaybackData = {
        ...ownPlaybackData,
        // Other sentences count now, so only the block is still the same.
        ...(currentBlock == null ? {} : { pendingStartIndex: currentBlock, pendingStartSentence: 0 }),
        pendingAutoplay: !isPaused && !reachedEnd,
    };
    void initialize({ retry: true });
}

function skippedSentencesNotice(count) {
    return count > 0
        ? `Skipped ${count} ${count === 1 ? 'sentence' : 'sentences'} ONNX can't read`
        : '';
}

/** One sentence the voice cannot read. A missing model would stop all of them. */
function isUnreadableText(error) {
    return error?.name === 'UnreadableTextError';
}

/** Left out before the start, and sentences that turned out to be unreadable. */
let skippedOnLoad = 0;
const unreadableSentences = new Set();
/** Reading went on to this chapter by itself, so it can also go on past it. */
let passesUnreadableChapter = false;

function showSkipNotice(count) {
    skippedOnLoad = count;
    unreadableSentences.clear();
    updateSkipNotice(count);
}

function updateSkipNotice(count) {
    if (!skipNoticeEl) return;
    skipNoticeEl.textContent = skippedSentencesNotice(count);
    skipNoticeEl.hidden = count === 0;
}

/** Whole-document sentences, plus how many the backend could not read. */
function documentExportSentences(chapters, settingsSnapshot) {
    let skippedCount = 0;
    let readableCount = 0;
    try {
        const exported = flattenDocumentExportSentences({
            chapters,
            planChapter: blocks => findSkippedBlocks(blocks, activeSkipRules()),
            processContent: (blocks, segmenter, chapterPlan) => {
                const result = processContentForBackend(
                    blocks, segmenter, settingsSnapshot, chapterPlan);
                skippedCount += result.skippedCount || 0;
                readableCount += result.sentences.length;
                return result;
            },
            segmenter: new Intl.Segmenter('en', { granularity: 'sentence' }),
        });
        return { exported, skippedCount };
    } catch (error) {
        if (skippedCount > 0 && readableCount === 0) {
            throw new Error(ONNX_NOTHING_TO_READ, { cause: error });
        }
        throw error;
    }
}

/** False when Save should not start (busy, budget full, or empty content). */
function canStartSaveAudioExport() {
    if (exportInFlight) return false;
    if (exportDownloadBudgetExhausted()) {
        statusEl.textContent =
            'Could not save audio: A previous export download is still finishing; try again shortly';
        // Re-sync disabled state from the outstanding-download budget.
        setExportUiBusy(false);
        return false;
    }
    const { scope } = chosenExport();
    // Entire-document collection decides readability; an image-only opening
    // chapter must not block Save when later chapters have speakable text.
    if (!sentences.length &&
        !(scope === EXPORT_SCOPE.DOCUMENT && documentExportAvailable)) {
        statusEl.textContent = 'Could not save audio: No selected sentence';
        return false;
    }
    return true;
}

function makeExportDownloadFile(controller, exportGeneration, saved) {
    return async ({ blob, filename, folder, release }) => {
        if (controller.signal.aborted ||
            audioManager.generation !== exportGeneration) {
            release?.();
            throwIfExportCancelled();
        }
        await downloadExportBlob(blob, filename, release, {
            signal: controller.signal, folder,
        });
        if (folder) {
            saved.folder = folder;
            saved.files++;
        }
    };
}

/** Where the files of a many-file export are, also when it stopped early. */
function savedFilesNotice({ files, folder }) {
    return files > 0
        ? `${files} ${files === 1 ? 'file is' : 'files are'} in your downloads, in the folder ${folder}`
        : '';
}

function reportSaveAudioExportResult(error, controller, skippedCount, saved) {
    const where = savedFilesNotice(saved);
    let parts;
    if (!error) {
        parts = [where || 'Download started', skippedSentencesNotice(skippedCount)];
    } else if (error?.name === 'AbortError' || controller.signal.aborted) {
        parts = ['Export cancelled', where];
    } else {
        parts = ['Could not save audio: ' + String(error.message || error), where];
    }
    statusEl.textContent = parts.filter(Boolean).join('. ');
}

function clearSaveAudioExportSession(controller) {
    if (exportAbortController === controller) exportAbortController = null;
    exportActiveIndex = null;
    exportOwnedEntry = null;
    exportFenceGeneration = null;
    setExportUiBusy(false);
}

function allocateDocumentExportRequestId() {
    return 'doc-export-' + Date.now().toString(36) + '-' +
        Math.random().toString(36).slice(2, 10);
}

/**
 * Ask the document reader for ordered chapter plain text without navigating.
 * @param {AbortSignal|null} signal
 * @returns {Promise<{ title: string, chapters: Array<{ href: string, label: string, text: string }> }>}
 */
function requestDocumentExportChapters(signal) {
    if (window.parent === window) {
        return Promise.reject(new Error(
            'Entire-document export is only available in the document reader'));
    }
    if (signal?.aborted) {
        return Promise.reject(
            new DOMException('Audio export cancelled', 'AbortError'));
    }
    const requestId = allocateDocumentExportRequestId();
    return new Promise((resolve, reject) => {
        const onMessage = (event) => {
            if (event.source !== window.parent ||
                event.origin !== window.location.origin ||
                event.data?.type !== 'KOKORO_EXPORT_DOCUMENT_RESPONSE' ||
                event.data.requestId !== requestId) {
                return;
            }
            cleanup();
            if (event.data.ok) {
                resolve({
                    title: event.data.title,
                    chapters: event.data.chapters,
                });
                return;
            }
            reject(new Error(event.data.error || 'Document export failed'));
        };
        const onAbort = () => {
            cleanup();
            window.parent.postMessage({
                type: 'KOKORO_EXPORT_DOCUMENT_CANCEL',
                requestId,
                readerSessionId: boundReaderSessionId(),
            }, window.location.origin);
            reject(new DOMException('Audio export cancelled', 'AbortError'));
        };
        const cleanup = () => {
            window.removeEventListener('message', onMessage);
            signal?.removeEventListener('abort', onAbort);
        };
        window.addEventListener('message', onMessage);
        signal?.addEventListener('abort', onAbort, { once: true });
        window.parent.postMessage({
            type: 'KOKORO_EXPORT_DOCUMENT_REQUEST',
            requestId,
            // Bind collection to the ACK'd player chapter, not a successor
            // document that may already be committed in the reader.
            revision: activeReaderRevision,
            // Scope the request to the reader tab that owns this iframe.
            readerSessionId: boundReaderSessionId(),
        }, window.location.origin);
    });
}

/** Run synthesis + download for one Save click after UI fences are set. */
async function executeScopedSaveAudioExport({
    controller,
    exportGeneration,
    scope,
    isOneFile,
    isSmallFile,
    exportCurrentIndex,
    exportSentences,
    saved,
}) {
    if (audioManager.generation !== exportGeneration ||
        controller.signal.aborted) {
        throwIfExportCancelled();
    }
    // Use the document-load snapshot — never re-read shared pending*
    // at Save time (another tab may already have flipped to FastAPI).
    const settingsSnapshot = sessionAudioSettings;
    if (!settingsSnapshot) {
        throw new Error('No loaded document settings for export');
    }

    let sentencesForExport = exportSentences;
    let indexForExport = exportCurrentIndex;
    let titleForExport = titleEl?.textContent || 'kokoro';
    let skippedCount = 0;

    if (scope === EXPORT_SCOPE.DOCUMENT) {
        // Keep the playback sentence list / index cache intact. Document
        // synthesis uses exportAudioForText on a separate entry.
        pause();
        updateExportProgress({
            phase: 'prepare',
            completed: 0,
            total: 1,
            message: 'Collecting chapters…',
        });
        const documentParts = await requestDocumentExportChapters(
            controller.signal);
        if (audioManager.generation !== exportGeneration ||
            controller.signal.aborted) {
            throwIfExportCancelled();
        }
        const wholeText = documentExportSentences(documentParts.chapters, settingsSnapshot);
        sentencesForExport = wholeText.exported;
        skippedCount = wholeText.skippedCount;
        assertExportBounds({
            indices: sentencesForExport.map((_, i) => i),
            sentences: sentencesForExport,
        });
        indexForExport = 0;
        if (typeof documentParts.title === 'string' &&
            documentParts.title.trim()) {
            titleForExport = documentParts.title.trim();
        }
    }

    const backend = resolveExportBackend(settingsSnapshot);
    // The player has only MP3 of the server, so PCM is always asked for anew.
    const needsServerPcm = isOneFile || (isSmallFile && backend === 'fastapi');
    const fetchAudioBytes = scope === EXPORT_SCOPE.DOCUMENT || needsServerPcm
        ? async (index) => {
            if (!isExportSessionLive(
                controller, exportGeneration, settingsSnapshot)) {
                throwIfExportCancelled();
            }
            const text = sentencesForExport[index]?.text;
            if (typeof text !== 'string') {
                throw new TypeError('Export sentence text missing at index ' +
                    index);
            }
            exportActiveIndex = index;
            let synthesized = null;
            try {
                synthesized = await awaitAbortable(
                    audioManager.exportAudioForText(text, {
                        settings: settingsSnapshot,
                        signal: controller.signal,
                        onSynthesisStart: (entry) => {
                            exportOwnedEntry = entry;
                        },
                        responseFormat: needsServerPcm ? 'pcm' : 'mp3',
                    }),
                    controller.signal,
                );
                if (!isExportSessionLive(
                    controller, exportGeneration, settingsSnapshot)) {
                    throwIfExportCancelled();
                }
                const fetched = await bytesFromAudioUrl(synthesized.url);
                if (!isExportSessionLive(
                    controller, exportGeneration, settingsSnapshot)) {
                    throwIfExportCancelled();
                }
                const audio = needsServerPcm
                    ? { bytes: wavFromServerPcm(fetched), contentType: 'audio/wav' } : fetched;
                const release = synthesized.release;
                synthesized = null; // ownership transferred to the orchestrator
                return { ...audio, release };
            } catch (error) {
                synthesized?.release?.();
                throw error;
            } finally {
                if (exportActiveIndex === index) {
                    exportActiveIndex = null;
                    exportOwnedEntry = null;
                }
            }
        }
        : (index) => fetchPinnedExportAudioBytes(index, {
            controller,
            exportGeneration,
            settingsSnapshot,
        });

    await runScopedAudioExport({
        scope,
        currentIndex: indexForExport,
        chapterRange: currentChapterRange({
            sentences: sentencesForExport, currentIndex: indexForExport, chapterStarts,
        }),
        sentences: sentencesForExport,
        backend,
        isOneFile: needsServerPcm,
        isSmallFile,
        pauseAfterMs: index => pauseAfterSentence(sentencesForExport, index, structurePauses),
        title: titleForExport,
        signal: controller.signal,
        isSessionValid: () =>
            isExportSessionLive(
                controller, exportGeneration, settingsSnapshot),
        onProgress: updateExportProgress,
        fetchAudioBytes: async (index) => {
            try {
                return await fetchAudioBytes(index);
            } catch (error) {
                if (!isUnreadableText(error)) throw error;
                skippedCount++;
                return null;
            }
        },
        downloadFile: makeExportDownloadFile(controller, exportGeneration, saved),
    });
    // A cancel that raced the final download must not report success.
    if (controller.signal.aborted ||
        audioManager.generation !== exportGeneration) {
        throwIfExportCancelled();
    }
    return skippedCount;
}

/** Run one Save Audio click: fence generation, synthesize, download. */
async function handleSaveAudioExportClick() {
    if (!canStartSaveAudioExport()) return;
    const { scope, isOneFile, isSmallFile } = chosenExport();
    const controller = new AbortController();
    exportAbortController = controller;
    // Fence chapter/document reloads: initialize() bumps generation via clear().
    const exportGeneration = audioManager.generation;
    exportFenceGeneration = exportGeneration;
    const exportSentences = sentences.slice();
    const exportCurrentIndex = currentIndex;
    setExportUiBusy(true);
    updateExportProgress({
        phase: 'synthesize',
        completed: 0,
        total: 1,
        message: 'Starting export…',
    });

    let error = null;
    let skippedCount = 0;
    const saved = { files: 0, folder: '' };
    try {
        skippedCount = await executeScopedSaveAudioExport({
            controller,
            exportGeneration,
            scope,
            isOneFile,
            isSmallFile,
            exportCurrentIndex,
            exportSentences,
            saved,
        });
    } catch (caught) {
        error = caught;
    }
    reportSaveAudioExportResult(error, controller, skippedCount, saved);
    clearSaveAudioExportSession(controller);
}

// Scoped export (#197): sentence / chapter / article from the loaded player
// content. Local backends merge WAV; FastAPI downloads separate MP3 parts, or merges PCM.
if (saveAudioBtn) {
    saveAudioBtn.addEventListener('click', () => {
        void handleSaveAudioExportClick();
    });
}

if (cancelExportBtn) {
    cancelExportBtn.addEventListener('click', () => {
        exportAbortController?.abort();
        // Evict only the export's pending index — never the playback sentence.
        if (exportActiveIndex !== null) {
            cancelInFlightExportSynthesis(exportActiveIndex);
        }
        if (exportProgressLabel) {
            exportProgressLabel.textContent = 'Cancelling…';
        }
        statusEl.textContent = 'Cancelling export…';
    });
}

// Keyboard shortcuts (in-player; does not claim Chrome extension command slots)
window.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (isEditableKeyboardTarget(e.target)) return;
    if (e.code === 'Space') {
        e.preventDefault(); // Prevent scrolling
        playPauseBtn.click();
        return;
    }
    if (e.code === 'ArrowLeft' || e.code === 'Comma') {
        e.preventDefault();
        seekBackBtn.click();
        return;
    }
    if (e.code === 'ArrowRight' || e.code === 'Period') {
        e.preventDefault();
        seekFwdBtn.click();
    }
});

// Handle messages from parent for navigation / chrome state
window.addEventListener('message', (event) => {
    if (event.data === 'NAV_NEXT') {
        navigate(currentIndex + 1);
    } else if (event.data === 'NAV_PREV') {
        navigate(currentIndex - 1);
    } else if (event.source === window.parent && event.origin === window.location.origin &&
        event.data === 'PAUSE_KOKORO_PLAYER') {
        readerPauseRequested = true;
        // Reader Close sends PAUSE (iframe stays loaded). Stop scoped export so
        // synthesis / Save As dialogs cannot continue behind the document picker.
        abortActiveExport('session');
        // Invalidate an in-flight getAudio so a delayed result cannot start playing.
        navigationRequestId++;
        spinnerEl.style.display = 'none';
        sleepTimer.cancel();
        pause();
        activePlayer.stop();
    } else if (event.source === window.parent && event.origin === window.location.origin &&
        event.data === 'STOP_KOKORO_CHAPTER') {
        // Its text is not shown any more. Nobody asked for a pause, so the next
        // chapter may start by itself and the sleep timer goes on (#377).
        navigationRequestId++;
        spinnerEl.style.display = 'none';
        pause();
    } else if (event.source === window.parent && event.origin === window.location.origin &&
        event.data === 'RESUME_READER_AUTOPLAY') {
        readerPauseRequested = false;
        awaitingNextChapter = false; // a new document replaces that chapter
    } else if (event.source === window.parent &&
        event.origin === window.location.origin &&
        event.data?.type === 'KOKORO_READER_LAST_CHAPTER' &&
        event.data.revision === activeReaderRevision) {
        awaitingNextChapter = false;
        isLastChapter = true;
        showPlaybackEnd();
    } else if (event.data && event.data.action === 'KOKORO_OVERLAY_STATE') {
        applyOverlayChromeState(event.data);
    }
});

window.addEventListener('message', (event) => {
    const sessionId = boundReaderSessionId();
    if (!sessionId) {
        if (event.data?.action === 'RELOAD_DATA') void openReading(event.data.readingId);
        return;
    }
    if (event.data?.type !== 'KOKORO_READER_RELOAD' ||
        event.source !== window.parent || event.origin !== window.location.origin) return;

    const snapshot = event.data.snapshot;
    const revision = snapshot?.pendingReaderReloadRevision;
    if (snapshot?.pendingReaderSessionId !== sessionId ||
        !Number.isSafeInteger(revision) || revision <= 0) return;
    if (readerSnapshot?.pendingReaderSessionId === sessionId &&
        revision <= readerSnapshot.pendingReaderReloadRevision) return;

    // Chapters of one document share the timer; another document does not.
    if (readerSnapshot && snapshot.pendingDocumentGeneration !==
        readerSnapshot.pendingDocumentGeneration) {
        sleepTimer.cancel();
        readingSkippedText = false;
        chosenSpeed = null;
        chosenVolume = null;
    }
    readerSnapshot = snapshot;
    void initialize();
});

playPauseBtn.addEventListener('click', () => {
    // The element is also paused while the next sentence is being generated,
    // so its state does not tell whether the user wants playback.
    if (isPaused || reachedEnd) {
        readerPauseRequested = false; // explicit user Play can resume after Close
        if (new URLSearchParams(window.location.search).get('waitForData') === 'true') {
            postToHostPage({
                type: 'KOKORO_READER_RESUMED', revision: activeReaderRevision,
            });
        }
        resume();
    } else {
        pause();
    }
});

seekBackBtn.addEventListener('click', () => {
    navigate(currentIndex - 1);
});

seekFwdBtn.addEventListener('click', () => {
    navigate(currentIndex + 1);
});

if (sleepSelect) {
    // Only documents have chapters; a webpage ends by itself.
    if (onOriginWebpage()) sleepSelect.querySelector('[value="chapter"]')?.remove();
    sleepSelect.addEventListener('change', () => sleepTimer.set(sleepSelect.value));
}

/** Set in the player. They win over the defaults until another text is opened (#350). */
let chosenSpeed = null;
let chosenVolume = null;

function setSpeed(speed) {
    speedSelect.value = speed;
    audioEl.playbackRate = Number.parseFloat(speed);
}

const volumeControl = createVolumeControl(audioEl);
const volumeValueEl = document.getElementById('volumeValue');

function setVolume(value) {
    const volume = normalizeVolume(value);
    volumeControl.set(volume);
    const percent = `${Math.round(volume * 100)}%`;
    if (volumeValueEl) volumeValueEl.textContent = percent;
    if (!volumeSlider) return;
    volumeSlider.value = volume;
    volumeSlider.setAttribute('aria-valuetext', percent);
}

speedSelect.addEventListener('change', () => {
    chosenSpeed = speedSelect.value;
    setSpeed(chosenSpeed);
    showTimeLeft();
});

volumeSlider?.addEventListener('input', () => {
    chosenVolume = volumeSlider.value;
    setVolume(chosenVolume);
});

audioEl.addEventListener('ratechange', () => {
    // Sync dropdown if changed externally
    if (Math.abs(audioEl.playbackRate - parseFloat(speedSelect.value)) > 0.1) {
        speedSelect.value = "1.0"; // Fallback or find closest
    }
});

skipRuleToggle.addEventListener('click', toggleSkippedText);

retryBtn.addEventListener('click', () => {
    // Without sentences the text was not loaded, so it starts where it was to start.
    const failed = currentPlace();
    if (failed) {
        ownPlaybackData = {
            ...ownPlaybackData, pendingAutoplay: true,
            pendingStartIndex: failed.blockIndex, pendingStartSentence: failed.sentence,
        };
    }
    void initialize({ retry: true });
});

audioEl.addEventListener('waiting', () => {
    if (!arrivingClip) return;
    spinnerEl.style.display = 'block';
    if (audioEl.currentTime > 0) arrivingClip.waitForRest();
});
audioEl.addEventListener('playing', () => {
    if (!arrivingClip) return;
    spinnerEl.style.display = 'none';
    // For the browser tests: first byte, first piece added, and sound are not the same.
    window.__kokoroClipTimes ??= { ...arrivingClip.times, audible: performance.now() };
});
audioEl.addEventListener('error', () => {
    arrivingClip?.fail(audioEl.error);
});

const SENTENCE_GAP_MS = 50;
/** @type {{ timer: number, requestId: number }|null} */
let sentenceGap = null;
let structurePauses = 'off';

function reportSentenceEnd() {
    const chapter = currentChapterRange({ sentences, currentIndex, chapterStarts });
    sleepTimer.sentenceEnded({ chapterEnded: currentIndex === chapter.end - 1 });
}

/** Whether reading goes on in the next chapter after the current sentence. */
function goesOnWithNextChapter() {
    return continuousReaderEnabled && !isLastChapter && !readerPauseRequested && !isPaused &&
        currentIndex === sentences.length - 1 && Number.isSafeInteger(activeReaderRevision);
}

/** Silence before the next sentence: longer where a paragraph or heading ends (#413). */
function gapAfterSentence() {
    if (isPaused) return SENTENCE_GAP_MS;
    const pause = goesOnWithNextChapter()
        ? pauseAfterBlock(sentences[currentIndex], structurePauses)
        : pauseAfterSentence(sentences, currentIndex, structurePauses);
    return Math.max(SENTENCE_GAP_MS, pause / audioEl.playbackRate);
}

/** Go on now if the player is between two sentences. False if it is not. */
function endSentenceGap() {
    if (!sentenceGap) return false;
    const { timer, requestId } = sentenceGap;
    sentenceGap = null;
    clearTimeout(timer);
    // A manual skip during the gap cancels this obsolete automatic step.
    if (requestId !== navigationRequestId) return false;
    if (goesOnWithNextChapter()) requestNextChapter();
    else void navigate(currentIndex + 1);
    return true;
}

audioEl.addEventListener('ended', () => {
    if (loadedIndex === currentIndex) readingPace.add(sentences[currentIndex]?.text, audioEl.duration);
    // Before the step below, which keeps a pause and so starts nothing.
    reportSentenceEnd();
    clearTimeout(sentenceGap?.timer);
    sentenceGap = {
        requestId: navigationRequestId, timer: setTimeout(endSentenceGap, gapAfterSentence()),
    };
});

audioEl.addEventListener('play', () => {
    isPaused = false;
    reachedEnd = false; // media keys start the element without resume()
    showTimeLeft();
    playPauseBtn.textContent = "Pause";
    if (sleepRemainingEl?.textContent.startsWith('Paused')) sleepRemainingEl.textContent = '';
    syncPlayPauseLabel();
    syncOriginPageHighlight();
});

audioEl.addEventListener('pause', () => {
    // Determine if this is a "real" pause or just the gap between sentences?
    // If it ended naturally, we don't want to set isPaused = true, because we want to continue.
    if (audioEl.ended || Math.abs(audioEl.currentTime - audioEl.duration) < 0.1) {
        return;
    }

    if (ignoreNextPause) {
        ignoreNextPause = false;
        return;
    }

    isPaused = true;
    playPauseBtn.textContent = "Play";
    syncPlayPauseLabel();
    clearOriginPageHighlight();
});

// --- Logic ---

// Listen for title updates from parent (reader.js)
window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'UPDATE_TITLE') {
        const titleEl = document.getElementById('pageTitle');
        if (titleEl) {
            titleEl.textContent = event.data.title;
            mediaControls.setTitle(event.data.title);
        }
    }
});

/** Settings of the website that this text came from. */
let siteSettings = {};

const PREFERENCE_KEYS = [
    'defaultSpeed', 'defaultVolume', 'autoScroll', 'highlightOnPage', 'highlightWords', 'theme', 'skipRules',
    'structurePauses',
];

/** Synced values win: local copies exist only where the popup saved settings. */
async function readPlaybackPreferences() {
    try {
        const synced = await browser.storage.sync.get(PREFERENCE_KEYS);
        return Object.fromEntries(PREFERENCE_KEYS
            .filter(key => synced?.[key] !== undefined)
            .map(key => [key, synced[key]]));
    } catch (error) {
        console.warn('Cannot read synced preferences', error);
        return {};
    }
}

async function readPreferences() {
    const [stored, synced] = await Promise.all([
        browser.storage.local.get([...PREFERENCE_KEYS, 'pendingAcceptanceProbe']),
        readPlaybackPreferences(),
    ]);
    return { ...stored, ...synced };
}

let readingRequestId = 0;

/**
 * Read the text that the background script keeps for this player under this id. Without
 * one, the player goes on with what it has.
 */
async function openReading(id) {
    const requestId = ++readingRequestId;
    const reading = await takeReading(id);
    if (requestId !== readingRequestId) return;
    if (reading) {
        sleepTimer.cancel(); // it is another article
        handedOver = null;
        await initialize({ reading });
    } else if (!ownPlaybackData) {
        await initialize(); // says that there is nothing to read
    }
}

async function initialize({ retry = false, reading = null } = {}) {
    const loadId = ++initializationRequestId;
    const wasPaused = isPaused;
    const scrollRevisionAtStart = autoScrollChangeRevision;
    const highlightRevisionAtStart = highlightOnPageChangeRevision;
    clearOriginPageHighlight();
    window.focus();
    retryBtn.style.display = 'none';
    statusEl.textContent = "Initializing...";

    // A chapter/document reload must not continue a prior scoped export against
    // the new sentence list (generation fence + AbortSignal).
    abortActiveExport('session');

    // Clear state and invalidate outstanding playback from the previous document.
    navigationRequestId++;
    sentences = [];
    currentIndex = 0;
    loadedIndex = null;
    loadingPosition = 0;
    reachedEnd = false;
    nothingFromStart = false;
    isLastChapter = false;
    const retryData = retry ? ownPlaybackData : null;
    ownPlaybackData = retryData;
    continuousReaderEnabled = false;
    activeReaderRevision = null;
    documentExportAvailable = false;
    chapterStarts = [];
    sessionAudioSettings = null;
    showSkipNotice(0);
    skipRuleNoticeEl.hidden = true;
    audioManager.clear();
    wordHighlight.clear();
    textDisplay.textContent = '';
    showTimeLeft();

    const urlParams = new URLSearchParams(window.location.search);
    const waitsForData = urlParams.get('waitForData') === 'true';
    const sessionId = waitsForData ? boundReaderSessionId() : null;
    const snapshot = readerSnapshot;
    const takeSession = retry || reading ? null : movedSession();
    const stored = await readPreferences();
    // A newer chapter can finish loading while an earlier storage read is
    // still pending. Never paint or start playback from a superseded read.
    if (loadId !== initializationRequestId) return;

    if (takeSession) {
        const session = await takeSession();
        if (loadId !== initializationRequestId) return;
        if (!session) {
            statusEl.textContent = 'This reading has ended. Start it again from the page.';
            // In a page, the window has kept the reading: it did not wait this long.
            postToHostPage('CLOSE_KOKORO_PLAYER');
            return;
        }
        handedOver = session;
        sourcePage = session.source;
        readingSkippedText = handedOver.readingSkippedText;
    }
    const ownData = retryData || reading || handedOver?.data || (sessionId ? snapshot : null);
    if (waitsForData && (!sessionId || ownData?.pendingReaderSessionId !== sessionId)) {
        statusEl.textContent = "Waiting for document...";
        return;
    }
    const data = { ...stored, ...ownData };
    // The website's own settings win over the general ones (#205).
    Object.assign(data, data.pendingSiteSettings);
    siteSettings = data.pendingSiteSettings || {};
    skipRules = normalizeSkipRules(data.skipRules);
    structurePauses = data.structurePauses;
    // The reader keeps this choice for the other chapters of a document.
    if (!retry && !readerSnapshot && !handedOver) readingSkippedText = false;

    // Bind this player generation to the provider context loaded with the
    // document — later popup/tab pending* writes must not redirect synthesis.
    sessionAudioSettings = Object.fromEntries(
        AUDIO_SETTINGS_KEYS.map((key) => [key, data[key]]));
    audioManager.setDefaultSettings(sessionAudioSettings);
    readingPace.useVoice(fingerprintAudioSettings(sessionAudioSettings));
    highlightWords(data.highlightWords === true);

    syncAcceptanceProbe(data.pendingAcceptanceProbe);
    syncBackendBadge(data.pendingTtsBackend);

    if (autoScrollChangeRevision === scrollRevisionAtStart) {
        window.kokoroAutoScroll = data.autoScroll === true;
    }
    if (highlightOnPageChangeRevision === highlightRevisionAtStart) {
        window.kokoroHighlightOnPage = data.highlightOnPage === true;
    }
    // Only the extension's own EPUB reader iframe may request another TOC
    // entry; ordinary webpage overlays never emit chapter-advance messages.
    continuousReaderEnabled = urlParams.get('waitForData') === 'true' &&
        data.pendingContinuousReader === true;
    // Track the published chapter revision for every reader iframe reload so
    // progress events can be provenance-checked (not only continuous handoff).
    activeReaderRevision = urlParams.get('waitForData') === 'true' &&
        Number.isSafeInteger(data.pendingReaderReloadRevision) &&
        data.pendingReaderReloadRevision > 0
        ? data.pendingReaderReloadRevision : null;
    documentExportAvailable = urlParams.get('waitForData') === 'true' &&
        data.pendingDocumentExportAvailable === true;
    chapterStarts = Array.isArray(data.pendingChapterStarts)
        ? data.pendingChapterStarts.filter(Number.isInteger) : [];

    if (!data.pendingText) {
        statusEl.textContent = 'This reading has ended. Start it again from the page.';
        return;
    }
    ownPlaybackData = Object.fromEntries(Object.entries(data)
        .filter(([key]) => key.startsWith('pending') && key !== 'pendingAcceptanceProbe'));

    if (data.theme === 'dark') {
        document.documentElement.classList.add('dark-theme');
        localStorage.setItem('kokoro-theme', 'dark');
    } else {
        document.documentElement.classList.remove('dark-theme');
        localStorage.setItem('kokoro-theme', 'light');
    }

    // Set custom pronunciations for the text processor
    window.kokoroCustomPronunciations = data.pendingCustomPronunciations || {};

    titleEl.textContent = data.pendingTitle || "Kokoro TTS";
    mediaControls.setTitle(titleEl.textContent);
    if (windowSessionId()) document.title = titleEl.textContent;

    if (handedOver) {
        chosenSpeed = handedOver.speed;
        chosenVolume = handedOver.volume;
        sleepTimer.set(...handedOver.sleep);
        if (handedOver.isActive) void activePlayer.start(); // also while paused
    } else if (!retry && onOriginWebpage()) { // another article
        chosenSpeed = null;
        chosenVolume = null;
    }
    // Nothing is stored until the popup has saved the settings once.
    setSpeed(chosenSpeed ?? (data.defaultSpeed || '1.0'));
    setVolume(chosenVolume ?? data.defaultVolume);

    // Pipeline
    // Use structured content if available, fallback to text
    const content = data.pendingContent || [{ type: 'text', content: data.pendingText }];

    // Process Content
    // Need segmenter
    const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
    const result = processContentForBackend(content, segmenter, sessionAudioSettings);

    sentences = result.sentences;
    showSkipNotice(result.skippedCount || 0);
    showSkipRuleNotice(result.skippedByRule || {});
    window.renderData = result.renderData; // Legacy global or just pass? renderText depends on it.

    audioManager.setSentences(sentences);
    refreshExportScopeOptions();

    renderText();

    postToHostPage('KOKORO_PLAYER_READY');
    showMoveButtons();
    if (handedOver) {
        const { place, position, isPlaying } = handedOver;
        handedOver = null;
        const placeIndex = place ? findStartSentence(place.blockIndex, place.sentence) : 0;
        if (placeIndex === -1) {
            showNothingFromStart(Math.max(0, sentences.length - 1));
            statusEl.textContent = NOTHING_LEFT_TO_READ;
        } else {
            const isSameText = sentences[placeIndex]?.text === place?.text;
            void navigate(placeIndex, isPlaying, isSameText ? position : 0);
        }
        return;
    }
    // Reader owns previous-book archive URLs. Acknowledge the chapter revision
    // only after its content has replaced the previous reader DOM — and
    // *before* the initial navigate() progress event so the reader can accept it.
    if (urlParams.get('waitForData') === 'true' &&
        Number.isSafeInteger(data.pendingReaderReloadRevision) &&
        data.pendingReaderReloadRevision > 0) {
        postToHostPage({
            type: 'KOKORO_READER_RELOAD_READY',
            revision: data.pendingReaderReloadRevision,
            readerSessionId: sessionId || data.pendingReaderSessionId,
        });
    }

    // The starting block may have nothing to read; go on from there, not from the top.
    const startBlock = data.pendingStartIndex || 0;
    const startSentenceIndex = findStartSentence(startBlock, data.pendingStartSentence);
    const initialIndex = startSentenceIndex !== -1
        ? startSentenceIndex : Math.max(0, sentences.length - 1);

    // Default to true for regular websites (where pendingAutoplay is missing),
    // but respect the EPUB reader's preference if provided.
    // Pause pressed while this chapter was loading applies to it.
    const pausedWhileLoading = isPaused && (awaitingNextChapter || !wasPaused);
    const continuesReading = awaitingNextChapter;
    awaitingNextChapter = false;
    const shouldAutoplay = data.pendingAutoplay !== false && !readerPauseRequested &&
        !pausedWhileLoading;
    // The reading list goes on by itself after the error.
    passesUnreadableChapter = continuesReading && shouldAutoplay && !data.pendingIsReadingList;
    // A file can hold several chapters: do not go back to the one before a skipped
    // one. "Skip again" does go back, to the last sentence that is read.
    nothingFromStart = !retry && startSentenceIndex === -1 &&
        result.renderData.some((block) => block.skipped && block.blockIndex >= startBlock);
    if (nothingFromStart) {
        showNothingFromStart(initialIndex);
    } else {
        navigate(initialIndex, shouldAutoplay);
    }
    const isUnreadable = sentences.length === 0 && result.skippedCount > 0;
    if (isUnreadable) {
        statusEl.textContent = ONNX_NOTHING_TO_READ;
        if (shouldAutoplay) reportPlaybackFailure();
    } else if (nothingFromStart ||
        (sentences.length === 0 && Object.keys(result.skippedByRule || {}).length > 0)) {
        statusEl.textContent = NOTHING_LEFT_TO_READ;
    }
    // Reading on also passes a picture page and a chapter that the voice cannot read (#351).
    // The reading list goes on by itself after the failure above.
    if ((nothingFromStart || sentences.length === 0) && continuesReading && shouldAutoplay &&
        continuousReaderEnabled && !(isUnreadable && data.pendingIsReadingList)) {
        requestNextChapter();
    }
}

const NOTHING_LEFT_TO_READ = 'Your skip settings leave nothing to read here.';

/** Everything from the chosen place on is skipped. */
function showNothingFromStart(lastIndex) {
    nothingFromStart = true;
    currentIndex = lastIndex;
    showPlaybackEnd();
}

/**
 * The sentence to start at, or -1. Other settings can split a block into fewer
 * sentences than when the place was saved; then its last sentence is the closest.
 */
function findStartSentence(startBlock, sentenceInBlock) {
    let index = sentences.findIndex(s => s.blockIndex >= startBlock);
    if (index === -1 || !Number.isInteger(sentenceInBlock)) return index;
    for (let i = 0; i < sentenceInBlock && sentences[index + 1]?.blockIndex === startBlock; i++) {
        index++;
    }
    return index;
}

/** Play in a chapter without text, such as one that could not be loaded, reads on (#376). */
function canPassEmptyChapter() {
    return sentences.length === 0 && continuousReaderEnabled && !isLastChapter &&
        !readerSnapshot?.pendingIsReadingList && Number.isSafeInteger(activeReaderRevision);
}

/** The reading list can go on to its next article (#201). */
function reportPlaybackFailure() {
    if (!Number.isSafeInteger(activeReaderRevision)) return;
    postToHostPage({ type: 'KOKORO_READER_PLAYBACK_FAILED', revision: activeReaderRevision });
}

function requestNextChapter() {
    awaitingNextChapter = true;
    statusEl.textContent = 'Loading next chapter...';
    postToHostPage({
        type: 'KOKORO_READER_CHAPTER_ENDED',
        revision: activeReaderRevision,
    });
}

function appendOverlayImageBlock(block) {
    const imageUrl = /^(?:https?:|blob:|file:|data:image\/)/i;
    if (typeof block.src !== 'string' || !imageUrl.test(block.src)) return;
    const src = block.src.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
        .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const fragment = window.DOMPurify.sanitize('<img src="' + src + '">', {
        ALLOWED_TAGS: ['img'],
        ALLOWED_ATTR: ['src'],
        ALLOWED_URI_REGEXP: imageUrl,
        RETURN_DOM_FRAGMENT: true,
    });
    const img = fragment.firstElementChild;
    if (!img?.hasAttribute('src')) return;
    img.style.maxWidth = '100%';
    img.style.height = 'auto';
    img.style.display = 'block';
    img.style.margin = '20px auto';
    img.style.borderRadius = '8px';
    img.style.boxShadow = '0 2px 8px rgba(0,0,0,0.1)';
    textDisplay.appendChild(img);
}

function appendOverlayCaptionBlock(block) {
    const div = document.createElement('div');
    div.textContent = block.text;
    div.className = 'caption';
    div.style.fontSize = '14px';
    div.style.color = 'var(--status-text)';
    div.style.textAlign = 'center';
    div.style.marginBottom = '20px';
    div.style.marginTop = '-10px'; // Pull closer to image
    div.style.padding = '0 10px';
    div.style.fontStyle = 'italic';
    textDisplay.appendChild(div);
}

function appendOverlaySilentBlock(block) {
    const div = document.createElement('div');
    div.textContent = block.text;
    div.style.fontSize = '12px';
    div.style.color = 'var(--status-text)';
    div.style.padding = '8px';
    div.style.margin = '15px 0';
    div.style.border = '1px dashed var(--border-color)';
    div.style.borderRadius = '4px';
    div.style.textAlign = 'center';
    div.style.userSelect = 'none'; // Hint it's not content
    textDisplay.appendChild(div);
}

function appendOverlayCodeBlock(block) {
    const container = document.createElement('div');
    container.style.margin = '20px 0';
    container.style.padding = '1px'; // Outer wrapper padding
    container.style.backgroundColor = '#1e1e1e';
    container.style.borderRadius = '8px';
    container.style.overflow = 'hidden';
    container.style.boxShadow = '0 4px 12px rgba(0,0,0,0.2)';

    const pre = document.createElement('pre');
    pre.style.margin = '0';
    pre.style.padding = '16px';
    pre.style.overflowX = 'auto';
    pre.style.color = '#d4d4d4';
    pre.style.fontFamily = "'JetBrains Mono', 'Fira Code', 'Menlo', 'Monaco', 'Consolas', monospace";
    pre.style.fontSize = '14px';
    pre.style.lineHeight = '1.5';
    pre.style.tabSize = '4';

    const code = document.createElement('code');
    code.textContent = block.content;
    pre.appendChild(code);
    container.appendChild(pre);
    textDisplay.appendChild(container);
}

function styleOverlayHtmlTables(div) {
    div.querySelectorAll('table').forEach(table => {
        table.style.minWidth = '100%';
        table.style.borderCollapse = 'collapse';
        table.style.fontFamily = 'sans-serif';
        table.style.fontSize = '0.9em';
        table.querySelectorAll('th, td').forEach(cell => {
            cell.style.border = '1px solid var(--border-color)';
            cell.style.padding = '8px 12px';
        });
        table.querySelectorAll('th').forEach(header => {
            header.style.backgroundColor = 'var(--header-bg)';
            header.style.fontWeight = 'bold';
        });
    });
}

function styleOverlayHtmlFigures(div) {
    div.querySelectorAll('figure').forEach(fig => {
        fig.style.margin = '0';
        fig.style.textAlign = 'center';
        const img = fig.querySelector('img');
        if (img) {
            img.style.maxWidth = '100%';
            img.style.height = 'auto';
            img.style.borderRadius = '4px';
        }
        const caption = fig.querySelector('figcaption');
        if (caption) {
            caption.style.fontSize = '0.9em';
            caption.style.color = 'var(--status-text)';
            caption.style.marginTop = '8px';
            caption.style.fontStyle = 'italic';
        }
    });
}

function appendOverlayHtmlBlock(block) {
    const div = document.createElement('div');
    const tempDoc = new DOMParser().parseFromString(block.html, 'text/html');
    while (tempDoc.body.firstChild) {
        div.appendChild(tempDoc.body.firstChild);
    }
    div.style.margin = '20px 0';
    div.style.overflowX = 'auto'; // Horizontal scroll for wide tables
    div.style.padding = '10px';
    div.style.border = '1px solid var(--border-color)';
    div.style.borderRadius = '8px';
    styleOverlayHtmlTables(div);
    styleOverlayHtmlFigures(div);
    textDisplay.appendChild(div);
}

function createOverlayListItemContainer(block, listState) {
    if (!listState.currentList ||
        listState.currentList.dataset.listType !== block.listType ||
        parseInt(listState.currentList.dataset.depth) !== block.depth) {
        listState.currentList = document.createElement(block.listType === 'ol' ? 'ol' : 'ul');
        listState.currentList.dataset.listType = block.listType || 'ul';
        listState.currentList.dataset.depth = block.depth || 0;
        listState.currentList.style.paddingLeft = (20 + (block.depth * 20)) + 'px';
        listState.currentList.style.margin = '0 0 16px 0';
        textDisplay.appendChild(listState.currentList);
    }
    const container = document.createElement('li');
    container.style.marginBottom = '8px';
    // Code between two items ends the list here, but not its numbers.
    if (block.number !== undefined) container.value = block.number;
    if (block.isContinued) container.style.listStyleType = 'none';
    listState.currentList.appendChild(container);
    return container;
}

function createOverlayHeadingContainer(block) {
    const container = document.createElement(block.type);
    container.style.margin = '24px 0 16px 0';
    container.style.fontWeight = '700';
    container.style.lineHeight = '1.3';
    container.style.color = 'var(--text-color)';
    const level = parseInt(block.type.substring(1));
    const sizes = ['2em', '1.5em', '1.3em', '1.1em', '1em', '0.9em'];
    container.style.fontSize = sizes[level - 1] || '1em';
    textDisplay.appendChild(container);
    return container;
}

function createOverlayParagraphContainer(block) {
    const container = document.createElement('p');
    if (block.isQuote) {
        container.style.borderLeft = '4px solid var(--border-color)';
        container.style.paddingLeft = '16px';
        container.style.marginLeft = '20px';
        container.style.fontStyle = 'italic';
        container.style.color = 'var(--text-color)';
        container.style.marginBottom = '16px';
    } else {
        container.style.margin = '0 0 16px 0';
    }
    textDisplay.appendChild(container);
    return container;
}

function appendOverlaySentenceSpans(container, block) {
    block.sentences.forEach(s => {
        const span = document.createElement('span');
        if (s.html) {
            const tempDoc = new DOMParser().parseFromString(
                window.DOMPurify.sanitize(s.html), 'text/html');
            while (tempDoc.body.firstChild) {
                span.appendChild(tempDoc.body.firstChild);
            }
        } else {
            span.textContent = s.text;
        }
        span.appendChild(document.createTextNode(' '));
        span.className = 'sentence';
        span.dataset.index = s.index;
        span.onclick = (e) => {
            if (e.target.tagName === 'A') {
                e.stopPropagation();
                return;
            }
            navigate(s.index, true);
        };
        container.appendChild(span);
        sentences[s.index].element = span;
    });
}

function appendOverlayTextualBlock(block, listState) {
    let container;
    if (block.type === 'list-item') {
        container = createOverlayListItemContainer(block, listState);
    } else if (/^h[1-6]$/.test(block.type)) {
        listState.currentList = null;
        container = createOverlayHeadingContainer(block);
    } else {
        listState.currentList = null;
        container = createOverlayParagraphContainer(block);
    }
    if (block.skipped) {
        container.classList.add('skipped-text');
        container.title = 'Not read aloud';
        const content = new DOMParser().parseFromString(
            window.DOMPurify.sanitize(block.html), 'text/html');
        container.append(...content.body.childNodes);
        return;
    }
    appendOverlaySentenceSpans(container, block);
}

function appendOverlayRenderBlock(block, listState) {
    if (block.type === 'image') {
        listState.currentList = null;
        appendOverlayImageBlock(block);
        return;
    }
    if (block.type === 'caption') {
        listState.currentList = null;
        appendOverlayCaptionBlock(block);
        return;
    }
    if (block.type === 'silent') {
        listState.currentList = null;
        appendOverlaySilentBlock(block);
        return;
    }
    if (block.type === 'code') {
        listState.currentList = null;
        appendOverlayCodeBlock(block);
        return;
    }
    if (block.type === 'html') {
        listState.currentList = null;
        appendOverlayHtmlBlock(block);
        return;
    }
    if (block.type === 'paragraph' || block.type === 'list-item' || /^h[1-6]$/.test(block.type)) {
        appendOverlayTextualBlock(block, listState);
    }
}

function renderText() {
    textDisplay.textContent = '';
    if (!window.renderData) return;
    const listState = { currentList: null };
    window.renderData.forEach(block => appendOverlayRenderBlock(block, listState));
}

function showBlockedPlayback() {
    isPaused = true;
    playPauseBtn.textContent = "Play";
    syncPlayPauseLabel();
    statusEl.textContent = "Browser blocked autoplay. Click Play to start.";
    clearOriginPageHighlight();
}

function pause() {
    const wasPaused = isPaused;
    const waitsForNextChapter = goesOnWithNextChapter();
    isPaused = true;
    audioEl.pause();
    playPauseBtn.textContent = "Play";
    syncPlayPauseLabel();
    clearOriginPageHighlight();
    // Between two sentences: Play then starts the next one, and not the last one again.
    if (waitsForNextChapter) clearTimeout(sentenceGap?.timer);
    else if (!wasPaused) endSentenceGap();
}

/** Nothing plays any more, but Play can repeat the last sentence. */
function showPlaybackEnd() {
    reachedEnd = true;
    showTimeLeft();
    statusEl.textContent = 'Done';
    playPauseBtn.textContent = 'Play';
    syncPlayPauseLabel();
}

function resume() {
    reachedEnd = false;
    if (sentenceGap) {
        isPaused = false;
        if (endSentenceGap()) return;
    }
    if (canPassEmptyChapter()) {
        isPaused = false;
        playPauseBtn.textContent = 'Pause';
        syncPlayPauseLabel();
        requestNextChapter();
        return;
    }
    if (loadedIndex !== currentIndex) {
        // The element still holds an earlier sentence, or none.
        void navigate(currentIndex, true, loadingPosition);
        return;
    }
    isPaused = false;
    void activePlayer.start();
    const requestId = navigationRequestId;
    const clip = arrivingClip;
    audioEl.play().then(() => {
        // A successful user gesture clears the earlier autoplay-blocked text,
        // without changing status from a newer chapter/navigation request.
        if (requestId === navigationRequestId && !isPaused) {
            statusEl.textContent = `Playing sentence ${currentIndex + 1}/${sentences.length}`;
            syncOriginPageHighlight();
        }
    }).catch(e => {
        if (requestId !== navigationRequestId || isPaused) return;
        // The complete clip takes over from this one: see playCompleteClip().
        if (clip && ['NotSupportedError', 'AbortError'].includes(e.name)) return;
        if (e.name === 'NotAllowedError') {
            showBlockedPlayback();
            clearOriginPageHighlight();
            return;
        }
        console.warn("Resume failed", e);
        pause();
    });
    playPauseBtn.textContent = "Pause";
    syncPlayPauseLabel();
}

/** Marks a sentence as the current one and shows it. */
const wordHighlight = createWordHighlight(audioEl, () => {
    if (loadedIndex !== currentIndex || !sentences[currentIndex]) return null;
    const { element, sourceText } = sentences[currentIndex];
    const isOnPage = window.kokoroHighlightOnPage && onOriginWebpage();
    // As page-spoken-highlight.js looks for it.
    const pageText = isOnPage ? sourceText?.replace(/\s+/g, ' ').trim() : '';
    return { element, pageText, ...audioManager.spokenWords(currentIndex) };
}, (place) => {
    postToHostPage({ action: 'KOKORO_HIGHLIGHT_WORD_ON_PAGE', from: place?.from, to: place?.to });
});

/** Sentences of the server that are already here have no word times, so it starts a few sentences later. */
function highlightWords(isWanted) {
    audioManager.wantsWords = wordHighlight.turn(isWanted);
}

function moveToSentence(index) {
    wordHighlight.clear();
    sentences[currentIndex]?.element?.classList.remove('highlight');
    currentIndex = index;
    const { element } = sentences[currentIndex];
    element.classList.add('highlight');
    element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const progressBar = document.getElementById('progressBar');
    if (progressBar) progressBar.style.width = `${((currentIndex + 1) / sentences.length) * 100}%`;
}

const timeEstimateEl = document.getElementById('timeEstimate');
const readingPace = createReadingPace();

/** Time from the start of the current sentence to the end of the text. Nothing at the end. */
function showTimeLeft() {
    if (!timeEstimateEl) return;
    let characters = 0;
    if (!reachedEnd) {
        for (let i = currentIndex; i < sentences.length; i++) {
            if (!unreadableSentences.has(i)) characters += sentences[i].text.length;
        }
    }
    timeEstimateEl.textContent = characters === 0 ? ''
        : describeTimeLeft(readingPace.secondsFor(characters, Number.parseFloat(speedSelect.value)));
}

/** Tells the reader the place, with the chapter revision, so that late messages cannot fence bookmarks. */
function reportProgress() {
    if (!window.parent) return;
    const { blockIndex } = sentences[currentIndex];
    const progress = {
        type: 'KOKORO_READING_PROGRESS',
        blockIndex,
        sentenceIndex: currentIndex - sentences.findIndex(s => s.blockIndex === blockIndex),
    };
    if (Number.isSafeInteger(activeReaderRevision) && activeReaderRevision > 0) {
        progress.revision = activeReaderRevision;
    }
    postToHostPage(progress);
}

/** startedAt: where the player began, if it left out sentences on the way to this one. */
async function navigate(index, forcePlay = null, position = 0, startedAt = Math.max(0, index)) {
    if (index < 0) index = 0;
    if (index >= sentences.length) {
        // Next during the last sentence has nowhere to go; let it finish,
        // also when its audio is still being generated.
        const generating = sentences.length > 0 && loadedIndex !== currentIndex;
        const playing = !audioEl.paused && !audioEl.ended;
        if (!isPaused && (generating || playing)) return;
        showPlaybackEnd();
        clearOriginPageHighlight();
        return;
    }
    reachedEnd = false;
    nothingFromStart = false;
    loadingPosition = position;
    const requestId = ++navigationRequestId;

    // Capture current intention before we pause (which clobbers isPaused)
    const intendedPausedState = forcePlay !== null ? !forcePlay : isPaused;

    // Stop current playback immediately to prevent 'ended' event (and auto-skip)
    // while we are waiting for the new audio to generate.
    if (!audioEl.paused) {
        ignoreNextPause = true;
        audioEl.pause();
    } else {
        // Ensure flag is reset if we were already paused
        ignoreNextPause = false;
    }

    // Restore our intended state (since pause() listener sets isPaused = true)
    isPaused = intendedPausedState;
    if (!isPaused) void activePlayer.start();
    playPauseBtn.textContent = isPaused ? "Play" : "Pause";
    syncPlayPauseLabel();

    const step = index === currentIndex - 1 ? -1 : 1;

    moveToSentence(index);
    const currentSentence = sentences[currentIndex];

    // Scroll / highlight origin page if enabled (independent toggles).
    // EPUB/other document readers have no matching origin-page DOM.
    // Preserve source spelling and block context across the iframe boundary;
    // normalized TTS text is not necessarily present on the source page.
    if (window.kokoroAutoScroll && currentSentence.sourceText && onOriginWebpage()) {
        postToHostPage({
            action: 'KOKORO_SCROLL_TO_BLOCK',
            text: currentSentence.sourceText,
            blockText: currentSentence.sourceBlockText,
        });
    }
    // Clear on navigation start — restore only after audio actually plays
    // (play/resume handlers). Avoids painting while getAudio is in flight or
    // after a non-autoplay play() rejection that never fires 'play'.
    clearOriginPageHighlight();

    // After a sentence that was left out, only once this one has audio.
    if (startedAt === index) reportProgress();

    showTimeLeft();
    statusEl.textContent = `Playing sentence ${currentIndex + 1}/${sentences.length}`;
    // Retry is only actionable after a current playback failure, never during
    // navigation to a different sentence or a successful reinitialization.
    retryBtn.style.display = 'none';

    try {
        // Suppress obsolete queued prefetch and navigation work *before* the
        // new request enters the local WASM lane. Keep the active audio source
        // until the replacement is ready for retainWindow() to reclaim it.
        audioManager.prioritizeNavigation(currentIndex);
        spinnerEl.style.display = 'block';
        // A clip that still arrives cannot be played from the middle: the browser goes back.
        const clip = position > 0 ? { url: await audioManager.getAudio(currentIndex) }
            : await audioManager.getPlayback(currentIndex);
        if (requestId !== navigationRequestId) return; // Stale result
        spinnerEl.style.display = 'none';

        audioEl.src = clip.url;
        if (position > 0) audioEl.currentTime = position;
        loadingPosition = 0;
        arrivingClip = clip.failed ? clip : null;
        clip.failed?.then(() => playCompleteClip(clip, requestId));
        loadedIndex = currentIndex;
        if (startedAt !== index) reportProgress();
        // Only prune old cached URLs after replacing the active source.
        // Back/forward navigation and the next two prefetched sentences remain.
        audioManager.retainWindow(currentIndex);

        if (!isPaused) {
            startLoadedClip(requestId);
            playPauseBtn.textContent = "Pause";
        } else {
            playPauseBtn.textContent = "Play";
        }
        syncPlayPauseLabel();

        audioEl.playbackRate = parseFloat(speedSelect.value); // Re-apply speed

        // Prefetch next
        audioManager.prefetch(currentIndex + 1);
        audioManager.prefetch(currentIndex + 2);

    } catch (e) {
        if (isUnreadableText(e)) leaveOutSentence(e, requestId, step, startedAt);
        else showPlaybackError(e, requestId);
    }
}

/** Go on past a sentence the voice cannot read, and say so (#334). */
function leaveOutSentence(error, requestId, step, startedAt) {
    if (requestId !== navigationRequestId) return;
    unreadableSentences.add(currentIndex);
    updateSkipNotice(skippedOnLoad + unreadableSentences.size);
    if (step < 0 && currentIndex > 0) {
        void navigate(currentIndex - 1, null, 0, startedAt);
        return;
    }
    if (step > 0) reportSentenceEnd();
    if (currentIndex < sentences.length - 1) {
        void navigate(currentIndex + 1, null, 0, startedAt);
    } else if (loadedIndex === null && !(passesUnreadableChapter && goesOnWithNextChapter())) {
        moveToSentence(startedAt); // no sentence could be read, so Retry starts there again
        showPlaybackError(error, requestId);
    } else if (goesOnWithNextChapter()) {
        requestNextChapter();
    } else {
        spinnerEl.style.display = 'none';
        showPlaybackEnd();
    }
}

function startLoadedClip(requestId) {
    const clip = arrivingClip; // by the time play() rejects, another one may be loaded
    audioEl.play().catch(e => {
        // Ignore expected interruptions during rapid navigation
        if (e.name === 'AbortError' || e.message.includes('interrupted')) return;
        // playCompleteClip() takes over from a clip that cannot be played in pieces.
        if (clip && e.name === 'NotSupportedError') return;
        if (e.name === 'NotAllowedError') {
            if (requestId === navigationRequestId && !isPaused) showBlockedPlayback();
            return;
        }
        console.warn("Play failed", e, e.name);
        if (requestId === navigationRequestId) pause();
    });
}

/** Go on with the complete clip when one cannot be played while it arrives (#209). */
async function playCompleteClip(clip, requestId) {
    if (requestId !== navigationRequestId) return;
    spinnerEl.style.display = 'block';
    try {
        const url = await clip.complete;
        if (requestId !== navigationRequestId) return;
        spinnerEl.style.display = 'none';
        arrivingClip = null;
        const position = audioEl.currentTime; // what had arrived may have played on until now
        audioEl.src = url;
        audioEl.currentTime = position;
        audioEl.playbackRate = parseFloat(speedSelect.value);
        if (!isPaused) resume();
    } catch (e) {
        showPlaybackError(e, requestId);
    }
}

function showPlaybackError(e, requestId) {
    if (requestId !== navigationRequestId) return; // Do not overwrite newer status.
    arrivingClip = null;
    spinnerEl.style.display = 'none';
    if (e.name === 'AbortError') return;
    console.error("Playback error", e);
    const wasPlaying = !isPaused;
    // Do not let Play resume the preceding sentence under the failed one's
    // highlight. Clear the stale media source and expose the recovery action.
    isPaused = true;
    loadedIndex = null;
    audioEl.removeAttribute('src');
    audioEl.load();
    audioEl.playbackRate = Number.parseFloat(speedSelect.value); // load() resets it
    playPauseBtn.textContent = "Play";
    syncPlayPauseLabel();
    statusEl.textContent = playbackErrorStatus(e);
    retryBtn.style.display = 'inline-flex';
    clearOriginPageHighlight();
    if (wasPlaying) reportPlaybackFailure();
}

// Handle theme changes in real-time
browser.storage.onChanged.addListener((changes, areaName) => {
    // General choices do not change a player that follows its website's profile.
    if (areaName === 'local' && changes.autoScroll && !('autoScroll' in siteSettings)) {
        autoScrollChangeRevision++;
        window.kokoroAutoScroll = changes.autoScroll.newValue === true;
    }
    if (areaName === 'local' && changes.highlightOnPage &&
        !('highlightOnPage' in siteSettings)) {
        highlightOnPageChangeRevision++;
        window.kokoroHighlightOnPage = changes.highlightOnPage.newValue === true;
        syncOriginPageHighlight();
    }
    if (areaName === 'local' && changes.structurePauses) {
        structurePauses = changes.structurePauses.newValue;
    }
    if (areaName === 'local' && changes.highlightWords) {
        highlightWords(changes.highlightWords.newValue === true);
    }
    if (areaName === 'local' && changes.theme) {
        if (changes.theme.newValue === 'dark') {
            document.documentElement.classList.add('dark-theme');
            localStorage.setItem('kokoro-theme', 'dark');
        } else {
            document.documentElement.classList.remove('dark-theme');
            localStorage.setItem('kokoro-theme', 'light');
        }
    }
});

if (firstReadingId()) void openReading(firstReadingId());
else void initialize();
