try {
    if (typeof importScripts === 'function') {
        importScripts('browser-polyfill.min.js');
        importScripts('tts-providers.js');
        importScripts('local-voice-mixing.js');
        importScripts('site-profiles.js');
        importScripts('read-later.js');
        importScripts('toolbar-status.js');
        // Classic catalog lite + readiness (Chrome SW cannot dynamic-import ES modules).
        importScripts('model-catalog-lite.js');
        importScripts('local-model-readiness.js');
        importScripts('pronunciation-dictionary.js');
    }
} catch (e) {
    console.error("Polyfill load error:", e);
}

// Firefox loads helper scripts before this background script via its manifest.
// Jest uses the same pure helpers via CommonJS.
const TtsProviders = typeof require === 'function'
    ? require('./tts-providers.js')
    : globalThis.KokoroTtsProviders;
const SiteProfiles = typeof require === 'function'
    ? require('./site-profiles.js')
    : globalThis.KokoroSiteProfiles;
const ReadLater = typeof require === 'function'
    ? require('./read-later.js')
    : globalThis.KokoroReadLater;
const LocalVoice = typeof require === 'function'
    ? require('./local-voice-mixing.js')
    : globalThis.KokoroLocalVoiceMixing;
const ToolbarStatus = typeof require === 'function'
    ? require('./toolbar-status.js')
    : globalThis.KokoroToolbarStatus;
const LocalModelReadiness = typeof require === 'function'
    ? require('./local-model-readiness.js')
    : globalThis.KokoroLocalModelReadiness;
const PronunciationDictionary = typeof require === 'function'
    ? require('./pronunciation-dictionary.js')
    : globalThis.KokoroPronunciationDictionary;

browser.runtime.onInstalled.addListener(() => {
    // Not used any more.
    void browser.storage.local.remove(['pendingText', 'pendingContent', 'pendingTitle']);
    browser.contextMenus.create({
        id: "send-to-kokoro",
        title: "Send to Kokoro TTS",
        contexts: ["selection"]
    });
    browser.contextMenus.create({
        id: "read-article-kokoro",
        title: "Read Article with Kokoro TTS",
        contexts: ["page"]
    });
    browser.contextMenus.create({
        id: "queue-article",
        title: "Add Article to Queue",
        contexts: ["page"]
    });
    browser.contextMenus.create({
        id: "save-article",
        title: "Save Article for Later",
        contexts: ["page"]
    });
});

const MAX_FILENAME_CHARS = 80;
/** Most systems allow 255 bytes; the rest is for ".mp3" and " (1)". */
const MAX_FILENAME_BYTES = 240;

const utf8Length = (char) => {
    const code = char.codePointAt(0);
    if (code < 0x80) return 1;
    if (code < 0x800) return 2;
    return code < 0x10000 ? 3 : 4;
};

/** Windows keeps these names for devices, and Chromium refuses them on every system. */
const RESERVED_FILENAME = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9])$/;

/** Keep letters and digits of any script; everything else becomes one "_". */
const sanitizeFilename = (name) => {
    const words = name.normalize('NFC').toLowerCase()
        .match(/[\p{L}\p{M}\p{N}]+/gu) || [];
    // Trim by code point so a surrogate pair is never cut in half.
    let bytes = 0;
    let safe = '';
    for (const char of Array.from(words.join('_')).slice(0, MAX_FILENAME_CHARS)) {
        bytes += utf8Length(char);
        if (bytes > MAX_FILENAME_BYTES) break;
        safe += char;
    }
    const trimmed = safe.replace(/_$/, '') || 'audio';
    return RESERVED_FILENAME.test(trimmed) ? trimmed + '_' : trimmed;
};

const notify = (title, message) => {
    browser.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon48.png',
        title: title,
        message: message
    });
};

let isChecking = false;
/** Set when checkApiStatus is requested while a probe is already in flight. */
let pendingToolbarCheck = false;
/** Shared promise so callers can await a coalesced in-flight check. */
let toolbarCheckPromise = null;

function applyToolbarStatus(status) {
    const kind = status?.kind || ToolbarStatus.KIND.UNKNOWN;
    const title = ToolbarStatus.titleForStatus(status);
    browser.action.setIcon({ path: ToolbarStatus.iconPathsForKind(kind) });
    if (browser.action.setTitle) {
        browser.action.setTitle({ title });
    }
    return { kind, title, backend: status?.backend || null };
}

/**
 * Read-only local readiness from validated-revision keys + Cache Storage metadata.
 * Never probes FastAPI and never initializes a heavy TTS runtime.
 * Uses classic-script helpers (importScripts / catalog lite) — no dynamic import().
 */
async function probeLocalToolbarStatus(backend, settings) {
    if (typeof caches === 'undefined' || typeof caches.open !== 'function') {
        return {
            kind: ToolbarStatus.KIND.UNAVAILABLE,
            backend,
            detail: 'Cache Storage unavailable',
        };
    }
    if (!LocalModelReadiness || typeof LocalModelReadiness.probeLocalBackend !== 'function') {
        return {
            kind: ToolbarStatus.KIND.UNAVAILABLE,
            backend,
            detail: 'local readiness helper unavailable',
        };
    }
    try {
        return await LocalModelReadiness.probeLocalBackend(
            backend,
            settings,
            {
                origin: browser.runtime.getURL('/'),
                cacheStorage: caches,
                fetchImpl: fetch.bind(globalThis),
                responseClass: Response,
                streamClass: typeof TransformStream === 'function' ? TransformStream : undefined,
                storageLocal: browser.storage.local,
            },
            {
                classifyLocalReadiness: ToolbarStatus.classifyLocalReadiness,
                normalizeOnnxVoiceAsset: LocalVoice.normalizeOnnxVoiceAsset,
                onnxFixedVoice: LocalVoice.ONNX_FIXED_VOICE_ASSET,
            }
        );
    } catch (error) {
        console.warn('Kokoro: local toolbar status probe failed', error);
        return {
            kind: ToolbarStatus.KIND.FAILED,
            backend,
            detail: String(error?.message || error || 'probe failed'),
        };
    }
}

async function probeFastApiToolbarStatus(apiUrl, apiKey) {
    let normalized = apiUrl;
    if (!normalized.endsWith('/')) normalized += '/';

    const tryFetch = async (url) => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3000);
        try {
            return await fetch(url, {
                signal: controller.signal,
                headers: TtsProviders.apiKeyHeaders(apiKey, url, normalized),
            });
        } finally {
            clearTimeout(timeoutId);
        }
    };

    let connected = false;
    try {
        const testUrl = new URL('test', normalized).href;
        const resp = await tryFetch(testUrl);
        if (resp.ok) {
            const json = await resp.json();
            if (json.status === 'ok') connected = true;
        }
    } catch (_) { /* ignore */ }

    if (!connected) {
        try {
            const healthUrl = new URL('/health', new URL(normalized).origin).href;
            const resp = await tryFetch(healthUrl);
            if (resp.ok) {
                const json = await resp.json();
                if (json.status === 'healthy') connected = true;
            }
        } catch (_) { /* ignore */ }
    }

    // Servers that expose speech/models but not /test or /health still count as
    // reachable. Require an OpenAI-style `{ data: [...] }` body so an HTML 200
    // landing page cannot paint a false green toolbar (#208).
    if (!connected) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3000);
        try {
            const modelsUrl = new URL('models', normalized).href;
            const resp = await fetch(modelsUrl, {
                signal: controller.signal,
                headers: TtsProviders.apiKeyHeaders(apiKey, modelsUrl, normalized),
            });
            if (resp.ok) {
                const json = await resp.json();
                if (json && Array.isArray(json.data)) connected = true;
            }
        } catch (_) { /* ignore */ } finally {
            clearTimeout(timeoutId);
        }
    }

    return {
        kind: connected ? ToolbarStatus.KIND.READY : ToolbarStatus.KIND.UNREACHABLE,
        backend: TtsProviders.FASTAPI,
        detail: null,
    };
}

const checkApiStatus = async () => {
    // Coalesce overlapping requests so a backend switch during a slow FastAPI
    // probe is not dropped by the in-flight guard (#208 race).
    if (isChecking && toolbarCheckPromise) {
        pendingToolbarCheck = true;
        return toolbarCheckPromise;
    }
    isChecking = true;
    toolbarCheckPromise = (async () => {
        try {
            do {
                pendingToolbarCheck = false;
                const settings = await browser.storage.sync.get({
                    apiUrl: 'http://127.0.0.1:8880/v1/',
                    apiKey: '',
                    ttsBackend: TtsProviders.FASTAPI,
                    mediaPipeVariant: 'cpu',
                    onnxVoiceAsset: 'voices/af.bin',
                });
                let backend;
                try {
                    backend = TtsProviders.resolveBackend(settings.ttsBackend);
                } catch (_) {
                    applyToolbarStatus({
                        kind: ToolbarStatus.KIND.UNKNOWN,
                        backend: settings.ttsBackend,
                        detail: 'unknown backend',
                    });
                    continue;
                }

                let status;
                if (backend !== TtsProviders.FASTAPI) {
                    // Do not probe an HTTP server when a local engine was selected.
                    status = await probeLocalToolbarStatus(backend, settings);
                } else {
                    status = await probeFastApiToolbarStatus(settings.apiUrl, settings.apiKey);
                }

                // If prefs changed during the probe, skip applying the stale result
                // and loop with the latest settings.
                if (pendingToolbarCheck) continue;

                const latest = await browser.storage.sync.get({
                    ttsBackend: TtsProviders.FASTAPI,
                });
                // A change during the get (e.g. apiUrl) sets the pending flag; do
                // not apply the previous endpoint/backend probe result.
                if (pendingToolbarCheck) continue;
                let latestBackend;
                try {
                    latestBackend = TtsProviders.resolveBackend(latest.ttsBackend);
                } catch (_) {
                    latestBackend = null;
                }
                if (latestBackend !== backend) {
                    pendingToolbarCheck = true;
                    continue;
                }

                applyToolbarStatus(status);
            } while (pendingToolbarCheck);
        } catch (e) {
            console.error('Toolbar status check failed completely:', e);
            applyToolbarStatus({
                kind: ToolbarStatus.KIND.UNKNOWN,
                backend: null,
                detail: String(e?.message || e),
            });
        } finally {
            isChecking = false;
            toolbarCheckPromise = null;
            // A request may have arrived after the loop exited but before we cleared
            // the lock — schedule one more pass.
            if (pendingToolbarCheck) {
                pendingToolbarCheck = false;
                void checkApiStatus();
            }
        }
    })();
    return toolbarCheckPromise;
};

/**
 * FastAPI-only minute alarm — cleared while a local backend is selected (#208).
 * Generation token discards stale sync results when backend flips rapidly, so an
 * older MediaPipe read cannot clear an alarm that a newer FastAPI sync just created.
 */
let toolbarAlarmSyncGeneration = 0;

async function syncToolbarAlarm() {
    const generation = ++toolbarAlarmSyncGeneration;
    try {
        const { ttsBackend } = await browser.storage.sync.get({
            ttsBackend: TtsProviders.FASTAPI,
        });
        if (generation !== toolbarAlarmSyncGeneration) return;
        if (TtsProviders.resolveBackend(ttsBackend) === TtsProviders.FASTAPI) {
            browser.alarms.create('api-check', { periodInMinutes: 1 });
        } else if (browser.alarms.clear) {
            await browser.alarms.clear('api-check');
        }
    } catch (_) {
        if (generation !== toolbarAlarmSyncGeneration) return;
        if (browser.alarms.clear) {
            try { await browser.alarms.clear('api-check'); } catch (__) { /* ignore */ }
        }
    }
}

// Initial check + alarm aligned to current backend.
void checkApiStatus().then(() => syncToolbarAlarm());

browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'api-check') {
        void checkApiStatus();
    }
});

// Refresh after backend/model preference changes, validation-key updates, and
// model-manager Cache Storage mutations (localModelCacheEpoch).
browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && (
        changes.apiUrl ||
        changes.apiKey ||
        changes.ttsBackend ||
        changes.mediaPipeVariant ||
        changes.onnxVoiceAsset
    )) {
        void checkApiStatus();
        if (changes.ttsBackend) void syncToolbarAlarm();
        return;
    }
    if (area === 'local' && Object.keys(changes).some((key) =>
        ToolbarStatus.isValidatedRevisionStorageKey(key) ||
        ToolbarStatus.isLocalModelCacheEpochKey(key)
    )) {
        void checkApiStatus();
    }
});

// Helper to ensure content script is injected
async function ensureContentScript(tabId) {
    try {
        // Try a simple ping
        await browser.tabs.sendMessage(tabId, { action: "PING" });
    } catch (e) {
        // If ping fails, inject
        console.log("Injecting content script into tab " + tabId);
        try {
            await browser.scripting.executeScript({
                target: { tabId: tabId },
                // Match manifest content_scripts order: position helpers before content.js
                files: ['browser-polyfill.min.js', 'readability.js', 'overlay-position.js', 'floating-mic-position.js', 'page-spoken-highlight.js', 'content.js']
            });
            // Brief wait for script to populate listener
            await new Promise(r => setTimeout(r, 100));
        } catch (err) {
            console.error("Failed to inject content script:", err);
            throw err;
        }
    }
}

/** Show the player in a tab, injecting the content script if it is missing. */
async function showPlayerInTab(tabId, mode, ids) {
    const message = { action: "SHOW_PLAYER", mode, ...ids };
    try {
        await browser.tabs.sendMessage(tabId, message);
    } catch (err) {
        console.log("Show player failed, trying to inject...", err);
        await ensureContentScript(tabId);
        await browser.tabs.sendMessage(tabId, message);
    }
}

const readingKeyPrefix = (tabId) => `playerReading:${tabId}:`;

/**
 * Open a player in a tab with this text and its settings. They wait in memory-only
 * storage under a random id, and the player in that tab that has the id takes them once.
 */
async function showReadingInTab(tabId, mode, reading) {
    const readingId = crypto.randomUUID();
    const key = readingKeyPrefix(tabId) + readingId;
    await browser.storage.session.set({ [key]: reading });
    try {
        await showPlayerInTab(tabId, mode, { readingId });
    } catch (error) {
        await browser.storage.session.remove(key);
        throw error;
    }
}

/** Readings that no player took, such as the first of two quick ones, go with their tab. */
browser.tabs.onRemoved?.addListener(async (tabId) => {
    const stored = await browser.storage.session.get(null);
    await browser.storage.session.remove(
        Object.keys(stored).filter((key) => key.startsWith(readingKeyPrefix(tabId))));
});

/** What this page's own profile changes; nothing if it cannot be read (#205). */
async function siteSettingsForPage(url) {
    try {
        const stored = await browser.storage.local.get({ [SiteProfiles.STORAGE_KEY]: {} });
        return SiteProfiles.settingsForUrl(stored?.[SiteProfiles.STORAGE_KEY], url);
    } catch (error) {
        console.warn('Cannot read site profiles', error);
        return {};
    }
}

/** Ask the page for its article. Reports a problem itself and returns null then. */
async function extractArticle(tab) {
    const parse = () => browser.tabs.sendMessage(tab.id, { action: "PARSE_ARTICLE" });
    try {
        // Robust Send: Try once, if fail, inject and retry
        try {
            const response = await parse();
            if (!response?.text) throw new Error("No text returned");
            return response;
        } catch (e) {
            console.log("Initial parse failed, trying to inject...", e);
            await ensureContentScript(tab.id);
            const response = await parse();
            if (response?.text) return response;
            notify("Kokoro TTS", "Could not extract article text.");
        }
    } catch (e) {
        console.error("Parse failed after retry:", e);
        notify("Kokoro TTS Error", "Reload the page to use this feature.");
    }
    return null;
}

/** Keep a copy of the page's article in the reading list (#201). */
async function saveArticle(tab, status) {
    const article = await extractArticle(tab);
    if (!article) return { success: false, reported: true, error: 'This page could not be read.' };
    try {
        const { replaced } = await ReadLater.addArticle(browser.storage.local, {
            title: tab.title, url: tab.url, content: article.content, text: article.text,
        }, status);
        const place = status === 'queued' ? 'Added to the queue.' : 'Saved for later.';
        return { success: true, message: replaced ? place + ' It replaces the earlier copy.' : place };
    } catch (error) {
        console.error('Cannot save the article', error);
        return { success: false, error: String(error?.message || error) };
    }
}

/**
 * Run `task` to its end: the browser ends the background after 30 seconds without
 * an extension API call (#373). In Firefox, also while a player waits for an answer (#406).
 */
async function withWorkerAlive(task) {
    const timer = setInterval(() => {
        void Promise.resolve(browser.runtime.getPlatformInfo()).catch(() => { /* only the call counts */ });
    }, 20_000);
    try {
        return await task();
    } finally {
        clearInterval(timer);
    }
}

/** Download mode with the Kokoro server: save the selected text as an MP3 file. */
function downloadSelection(text, settings, apiUrl, title) {
    const { rules } = PronunciationDictionary.normalizeStored(settings.customPronunciations);
    const body = {
        model: 'kokoro',
        input: PronunciationDictionary.applyRules(text, rules),
        voice: settings.voice,
        response_format: 'mp3',
        normalization_options: settings.normalizationOptions
    };
    return withWorkerAlive(async () => {
        notify("Kokoro TTS", "Generating audio...");
        const endpoint = new URL('audio/speech', apiUrl).href;
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...TtsProviders.apiKeyHeaders(settings.apiKey, endpoint, apiUrl),
            },
            body: JSON.stringify(body)
        });

        if (!response.ok) {
            const errText = await response.text();
            notify("Kokoro TTS Error", "API Error: " + response.status + " " + errText);
            return;
        }

        const blob = await response.blob();
        const filename = sanitizeFilename(title || "audio") + ".mp3";

        if (typeof browser.downloads === 'undefined') {
            console.error("Downloads API not available");
            notify("Kokoro TTS Error", "Downloads API is unavailable.");
            return;
        }
        try {
            await downloadFastApiMp3(blob, filename);
        } catch (downloadError) {
            notify("Kokoro TTS Error",
                "Download failed: " + (downloadError?.message || downloadError));
        }
    });
}

/** Speech blocks of the text that was selected when the context menu was opened (#398). */
async function selectedContent(tab, { frameId, selectionText }) {
    // The content script is only in the page itself, not in its frames.
    if (frameId || !selectionText) return null;
    try {
        const answer = await browser.tabs.sendMessage(
            tab.id, { action: "GET_SELECTION", text: selectionText }, { frameId: 0 });
        return answer?.content;
    } catch {
        return null; // no content script in this page
    }
}

async function handleTtsAction(tab, actionType, selectionText = "", selectionContent = null) {
    let text = "";
    let structuredContent = null;
    const isArticleMode = actionType === "read-article-kokoro" || actionType === "read-article";

    if (isArticleMode) {
        const article = await extractArticle(tab);
        if (!article) return;
        text = article.text;
        structuredContent = article.content;
    } else {
        text = selectionText;
        if (selectionText && selectionContent?.length) {
            structuredContent = selectionContent;
            // The browser can give the text of several paragraphs as one line.
            if (selectionContent.length > 1) text = selectionContent.map(block => block.content).join('\n\n');
        }
    }

    if (!text) return;

    // Get settings
    const settings = await browser.storage.sync.get({
        apiUrl: 'http://127.0.0.1:8880/v1/',
        apiKey: '',
        ttsBackend: TtsProviders.FASTAPI,
        mediaPipeVariant: 'cpu',
        // Without a default, get() leaves the key out. Empty falls back to localVoice.
        mediaPipeVoice: '',
        onnxVoiceAsset: 'voices/af.bin',
        localVoice: 'af_heart',
        voice: 'af_sarah(5)+af_nicole(3)+af_sky(2)',
        mode: 'stream',
        autoScroll: false,
        highlightOnPage: false,
        normalizationOptions: {
            normalize: true,
            unit_normalization: false,
            url_normalization: true,
            email_normalization: true,
            optional_pluralization_normalization: true,
            phone_normalization: true,
            replace_remaining_symbols: true,
            remove_emoji: false,
            caps_normalization: true,
        },
        customPronunciations: {}
    });
    const siteSettings = await siteSettingsForPage(tab.url);
    Object.assign(settings, siteSettings);

    let backend;
    let apiUrl;
    try {
        ({ backend, apiUrl } = TtsProviders.resolvePlaybackConnection(
            settings.ttsBackend, settings.apiUrl));
    } catch (error) {
        notify('Kokoro TTS Error', error.message);
        return;
    }
    // Both local engines run in the extension-owned audio player. Selected
    // text stays local; do not probe FastAPI or request server audio.

    // The shared resolver strips the server URL for both local providers.
    // Local engines synthesize in the player; scoped Save (sentence / chapter /
    // article) exports WAV there (#197). FastAPI still downloads MP3 here.
    if (backend !== TtsProviders.FASTAPI && settings.mode === 'download' && !isArticleMode) {
        notify('Kokoro TTS',
            'Local download opens the player. Use Save there to export WAV (sentence, chapter, or article).');
    }

    // Network connectivity matters only for the explicitly selected server backend.
    // Toolbar paint stays with checkApiStatus so a mid-flight backend switch cannot
    // be overwritten by a late /models success (#208).
    if (backend === TtsProviders.FASTAPI) {
        try {
            const statusUrl = new URL('models', apiUrl).href;
            const statusResp = await fetch(statusUrl, {
                headers: TtsProviders.apiKeyHeaders(settings.apiKey, statusUrl, apiUrl),
            });
            if (!statusResp.ok) {
                console.warn("Status check returned " + statusResp.status);
            }
            void checkApiStatus();
        } catch (e) {
            void checkApiStatus();
            notify("Kokoro TTS Error", `Could not connect to Kokoro API at ${apiUrl}. Is it running?`);
            return;
        }
    }

    try {
        if (backend === TtsProviders.FASTAPI && settings.mode === 'download' && !isArticleMode) {
            await downloadSelection(text, settings, apiUrl, tab.title);
        } else {
            // Stream mode: Trigger overlay in the content script
            const reading = {
                pendingText: text,
                pendingContent: structuredContent || [{ type: 'text', content: text }],
                pendingVoice: settings.voice,
                pendingApiUrl: apiUrl,
                pendingTtsBackend: backend,
                pendingMediaPipeVariant: settings.mediaPipeVariant,
                pendingLocalVoice: LocalVoice.mediaPipeVoiceFromSettings(settings),
                pendingOnnxVoiceAsset: LocalVoice.onnxVoiceAssetFromSettings(settings),
                pendingTitle: tab.title,
                pendingNormalizationOptions: settings.normalizationOptions,
                pendingCustomPronunciations: settings.customPronunciations,
                pendingSiteSettings: SiteProfiles.playerSettings(siteSettings),
                pendingAutoplay: true
            };

            // Send message to the active tab to show the overlay
            try {
                await showReadingInTab(tab.id, isArticleMode ? 'full' : 'popup', reading);
            } catch (finalErr) {
                notify("Kokoro TTS Error", "Could not open player. Try refreshing the page.");
                console.error(finalErr);
            }
        }

    } catch (e) {
        checkApiStatus();
        let msg = e.message;
        if (msg === "Failed to fetch") {
            msg = `Connection failed. Is Kokoro-FastAPI running on ${apiUrl}?`;
        }
        notify("Kokoro TTS Error", "Generation failed: " + msg);
    }
}

browser.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId === "queue-article" || info.menuItemId === "save-article") {
        const result = await saveArticle(
            tab, info.menuItemId === "queue-article" ? 'queued' : 'saved');
        if (!result.reported) notify("Kokoro TTS", result.message || result.error);
        return;
    }
    if (info.menuItemId === "send-to-kokoro") {
        await handleTtsAction(tab, info.menuItemId, info.selectionText, await selectedContent(tab, info));
    } else if (info.menuItemId === "read-article-kokoro") {
        await handleTtsAction(tab, info.menuItemId);
    }
});

/** In-flight FastAPI fetches keyed by optional requestId for hard-cancel. */
const ttsFetchControllers = new Map();

function cancelTtsFetch(requestId) {
    if (requestId == null) return { success: true };
    const controller = ttsFetchControllers.get(requestId);
    if (controller) {
        try { controller.abort(); } catch (_) { /* ignore */ }
        // Only drop the matching controller — never delete a replacement that
        // another player may have registered under a colliding key.
        if (ttsFetchControllers.get(requestId) === controller) {
            ttsFetchControllers.delete(requestId);
        }
    }
    return { success: true };
}

function ttsBackendCapabilitiesResponse(request) {
    // Read-only metadata must never probe FastAPI or download/load a model.
    // Real availability belongs to each runtime's status() path.
    try {
        return {
            success: true,
            capabilities: request.backend === undefined
                ? TtsProviders.listCapabilities()
                : [TtsProviders.getCapabilities(request.backend)],
        };
    } catch (error) {
        return { success: false, kind: 'invalid-backend', error: error.message };
    }
}

/**
 * Players that play server audio while it arrives (#209, server-clip.js), by
 * request id. The port only carries the bytes.
 */
const CLIP_PORT_PREFIX = 'kokoro-clip:';
const clipPorts = new Map();

browser.runtime.onConnect?.addListener((port) => {
    if (!port.name.startsWith(CLIP_PORT_PREFIX) ||
        !port.sender?.url?.startsWith(browser.runtime.getURL(''))) return;
    const requestId = port.name.slice(CLIP_PORT_PREFIX.length);
    clipPorts.set(requestId, port);
    port.onDisconnect.addListener(() => {
        clipPorts.delete(requestId);
        cancelTtsFetch(requestId); // the player is gone, or has everything
    });
});

function toBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

/** Reads a body of audio as pieces in base64. */
function audioPieces(body) {
    const reader = body.getReader();
    return {
        async read() {
            const { done, value } = await reader.read();
            return { done, value: value && { chunk: toBase64(value), byteLength: value.byteLength } };
        },
        cancel: () => reader.cancel(),
    };
}

/** One line has about 30 seconds of audio at most, which is far less than this. */
const MAX_CAPTION_LINE = 16 * 1024 * 1024;

/**
 * Reads the answer of /dev/captioned_speech (#415): one JSON object on each line, with a
 * piece of audio and the words in it.
 */
function captionedPieces(body) {
    const reader = body.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    let isLast = false;
    const nextLine = async () => {
        while (true) {
            const end = text.indexOf('\n');
            if (end >= 0 || isLast) {
                const line = end >= 0 ? text.slice(0, end) : text;
                text = end >= 0 ? text.slice(end + 1) : '';
                if (line.trim()) return line;
                if (end < 0) return null;
                continue;
            }
            if (text.length > MAX_CAPTION_LINE) throw new Error('Too much audio in one piece');
            const { done, value } = await reader.read();
            if (done) isLast = true;
            else text += value;
        }
    };
    return {
        async read() {
            const line = await nextLine();
            if (line === null) return { done: true };
            const { audio, timestamps } = JSON.parse(line);
            if (typeof audio !== 'string') throw new Error('No audio in the answer');
            const words = (Array.isArray(timestamps) ? timestamps : [])
                .filter((entry) => typeof entry?.word === 'string' && Number.isFinite(entry.start_time))
                .map((entry) => ({ word: entry.word, start: entry.start_time }));
            const padding = /=*$/.exec(audio.slice(-2))[0].length;
            return { done: false, value: { chunk: audio, words, byteLength: audio.length / 4 * 3 - padding } };
        },
        cancel: () => reader.cancel(),
    };
}

/** Pass the pieces on, reading each one only after the player has the last one. */
async function sendClip(reader, port, started, signal) {
    let received;
    let stop;
    const stopped = new Promise((_, reject) => {
        stop = () => reject(new DOMException('Aborted', 'AbortError'));
    });
    stopped.catch(() => {});
    port.onMessage.addListener(() => received?.());
    signal.addEventListener('abort', stop, { once: true });
    let sentBytes = 0;
    let firstBodyByteMs = null;
    try {
        while (true) {
            const { done, value } = await Promise.race([reader.read(), stopped]);
            if (done) return { sentBytes, firstBodyByteMs };
            if (!value?.byteLength) continue;
            firstBodyByteMs ??= performance.now() - started;
            const isReceived = new Promise((resolve) => { received = resolve; });
            port.postMessage({ chunk: value.chunk, words: value.words });
            await Promise.race([isReceived, stopped]);
            sentBytes += value.byteLength;
        }
    } catch (error) {
        reader.cancel().catch(() => {});
        throw error;
    } finally {
        signal.removeEventListener('abort', stop);
    }
}

/** For a player that does not play audio while it arrives. */
async function joinPieces(reader) {
    const chunks = [];
    const words = [];
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Uint8Array.from(atob(value.chunk), (char) => char.charCodeAt(0)));
        words.push(...value.words);
    }
    if (!chunks.length) throw new Error('No audio in the answer');
    return { dataUrl: await blobToDataUrl(new Blob(chunks, { type: 'audio/mpeg' })), words };
}

async function fetchTtsAudio(request) {
    const fetchController = new AbortController();
    const requestId = request.requestId;
    if (requestId != null) {
        // Refuse to overwrite another in-flight controller under the same key.
        if (ttsFetchControllers.has(requestId)) {
            return {
                success: false,
                error: 'Duplicate TTS request id',
            };
        }
        ttsFetchControllers.set(requestId, fetchController);
    }
    try {
        const selected = await browser.storage.sync.get({
            ttsBackend: TtsProviders.FASTAPI,
            apiUrl: 'http://127.0.0.1:8880/v1/',
            apiKey: '',
        });
        const selectedBackend = TtsProviders.resolveBackend(selected.ttsBackend);
        const requestedBackend = TtsProviders.resolveBackend(request.backend);
        if (selectedBackend !== TtsProviders.FASTAPI ||
            requestedBackend !== TtsProviders.FASTAPI) {
            return TtsProviders.unavailableResponse(
                selectedBackend !== TtsProviders.FASTAPI
                    ? selectedBackend
                    : requestedBackend
            );
        }
        if (fetchController.signal.aborted) {
            return { success: false, aborted: true, error: 'Aborted' };
        }
        const started = performance.now();
        const response = await fetch(request.endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                // The player keeps the server it started with; the key is that of the saved one.
                ...TtsProviders.apiKeyHeaders(
                    selected.apiKey, request.endpoint, selected.apiUrl),
            },
            body: JSON.stringify(request.payload),
            signal: fetchController.signal,
        });
        if (!response.ok) {
            const errText = await response.text();
            throw new Error(`API Error: ${response.status} ${errText}`);
        }
        const port = clipPorts.get(requestId);
        if (request.wantsWords) {
            const pieces = captionedPieces(response.body);
            const result = port ? await sendClip(pieces, port, started, fetchController.signal)
                : await joinPieces(pieces);
            return { success: true, ...result };
        }
        if (port && response.body?.getReader &&
            /^audio\/mpeg\b/i.test(response.headers.get('Content-Type') || '')) {
            return { success: true,
                ...await sendClip(audioPieces(response.body), port, started, fetchController.signal) };
        }
        // Stream the body so firstBodyByteMs is time-to-first-byte, not
        // full-buffer completion. This is TTFB, not decoded/playable TTFA.
        const { dataUrl, firstBodyByteMs } =
            await readTtsResponseAsDataUrl(response, started, fetchController.signal);
        return { success: true, dataUrl, firstBodyByteMs };
    } catch (e) {
        if (e?.name === 'AbortError' || fetchController.signal.aborted) {
            return { success: false, aborted: true, error: 'Aborted' };
        }
        console.error("Background fetch failed:", e);
        return { success: false, error: e.message };
    } finally {
        if (requestId != null &&
            ttsFetchControllers.get(requestId) === fetchController) {
            ttsFetchControllers.delete(requestId);
        }
    }
}

async function saveArticleOfActiveTab(state) {
    const tab = await activeTab();
    return tab ? saveArticle(tab, state) : { success: false, error: 'No page is open.' };
}

const TAKEOVER_TIMEOUT_MS = 10_000;
const PAGE_LOAD_TIMEOUT_MS = 15_000;

/** The window of a private page has to be private too (Firefox). */
function openPlayerWindow(id, isPrivate) {
    const url = browser.runtime.getURL(`overlay.html?windowSession=${id}`);
    if (browser.windows?.create) {
        return browser.windows.create({ url, type: 'popup', width: 460, height: 520,
            ...(isPrivate && { incognito: true }) });
    }
    // Firefox on Android has only tabs, and cannot be told to open a private one.
    if (isPrivate) throw new Error('No private window available');
    return browser.tabs.create({ url });
}

const ACTIVE_PLAYER_KEY = 'activePlayer';
let activePlayerChange = Promise.resolve();

async function activePlayer() {
    const stored = await browser.storage.session?.get(ACTIVE_PLAYER_KEY);
    return stored?.[ACTIVE_PLAYER_KEY];
}

/** Resolves to the player's answer, or undefined if it is not there any more. */
async function sendToPlayer({ tabId, frameId }, message) {
    try {
        return await browser.tabs.sendMessage(tabId, message, { frameId });
    } catch (_) {
        return undefined;
    }
}

/**
 * This player has started: the one before it pauses. See active-player.js. One change
 * at a time, so that the last of two quick starts is the one that plays.
 */
function setActivePlayer({ tab, frameId }) {
    activePlayerChange = activePlayerChange.then(async () => {
        const previous = await activePlayer();
        if (previous?.tabId === tab.id && previous.frameId === frameId) return;
        await browser.storage.session.set({ [ACTIVE_PLAYER_KEY]: { tabId: tab.id, frameId } });
        // Not awaited: a tab that the browser has frozen answers only when it is used again.
        if (previous) void sendToPlayer(previous, { action: 'PLAYER_REPLACED' });
    }).catch((error) => console.warn('Cannot change the active player', error));
    return activePlayerChange;
}

const PLAYER_ANSWER_TIMEOUT_MS = 1000;

/** The answer of a tab, or undefined if none comes: a frozen tab does not answer. */
async function answerInTime(answer) {
    let timeout;
    const result = await Promise.race([
        answer,
        new Promise((resolve) => { timeout = setTimeout(resolve, PLAYER_ANSWER_TIMEOUT_MS); }),
    ]);
    clearTimeout(timeout);
    return result;
}

/** False if there is no active player that can do this now. */
async function commandActivePlayer(command) {
    const player = await activePlayer();
    if (!player) return false;
    // A frozen tab gets the command when it is used again, which is too late to do it.
    const expiresAt = Date.now() + PLAYER_ANSWER_TIMEOUT_MS;
    return await answerInTime(
        sendToPlayer(player, { action: 'PLAYER_COMMAND', command, expiresAt })) === true;
}

/** Resolves to true when the new player has taken `key` out of storage, to false if it does not. */
function playerTakes(key) {
    return new Promise((resolve) => {
        const finish = (hasTaken) => {
            clearTimeout(timeout);
            browser.storage.onChanged.removeListener(listener);
            resolve(hasTaken);
        };
        const listener = (changes, area) => {
            if (area === 'session' && changes[key] && !changes[key].newValue) finish(true);
        };
        const timeout = setTimeout(() => finish(false), TAKEOVER_TIMEOUT_MS);
        browser.storage.onChanged.addListener(listener);
    });
}

/**
 * Hand a player's session over to another player (#207), which `open` starts. The session
 * waits in memory-only storage, and the old player keeps it if nobody takes it.
 */
async function handOver(key, session, open) {
    try {
        await browser.storage.session.set({ [key]: session });
        const taken = playerTakes(key);
        await open();
        if (await taken) return { success: true };
    } catch (error) {
        console.warn('Cannot move the player', error);
    }
    await browser.storage.session?.remove(key).catch(() => {});
    return { success: false };
}

/** Only the player itself may move, not the script in a webpage. */
function isPlayer(sender) {
    return sender?.url?.startsWith(browser.runtime.getURL('overlay.html')) === true;
}

/**
 * The page in a tab, as its content script reports it: without the "tabs" permission
 * the browser does not tell. Null if the tab shows a page of the browser itself.
 */
function pageInTab(tabId) {
    return answerInTime(
        browser.tabs.sendMessage(tabId, { action: 'GET_PAGE' }, { frameId: 0 }).catch(() => null));
}

/** Hand a webpage player's session to a window of its own. */
async function movePlayerToWindow(session, sender) {
    if (!isPlayer(sender)) return { success: false };
    const { id: tabId, windowId, incognito } = sender.tab;
    const page = await pageInTab(tabId);
    const source = page ? { ...page, tabId, windowId } : null;
    const id = crypto.randomUUID();
    return handOver(`playerWindow:${id}`, { ...session, source }, // key as in player-window.js
        () => openPlayerWindow(id, incognito === true));
}

const REPLACED_TABS_KEY = 'replacedTabs';
let replacedTabsChange = Promise.resolve();

// Chrome can give a tab another id when it unloads it to save memory.
browser.tabs.onReplaced?.addListener((newId, oldId) => {
    replacedTabsChange = replacedTabsChange.then(async () => {
        const replaced = await replacedTabs();
        await browser.storage.session.set({ [REPLACED_TABS_KEY]: { ...replaced, [oldId]: newId } });
    }).catch((error) => console.warn('Cannot follow a tab', error));
});

async function replacedTabs() {
    const stored = await browser.storage.session?.get(REPLACED_TABS_KEY);
    return stored?.[REPLACED_TABS_KEY] || {};
}

/** The id that a tab has now. */
async function currentTabId(tabId) {
    await replacedTabsChange;
    const replaced = await replacedTabs();
    let id = tabId;
    while (replaced[id]) id = replaced[id];
    return id;
}

const withoutHash = (url) => url.split('#')[0];

/** The tab that still shows the page a reading came from, or null. */
async function sourceTab(source) {
    const tab = await browser.tabs.get(await currentTabId(source.tabId)).catch(() => null);
    if (!tab || tab.discarded) return tab;
    const page = await pageInTab(tab.id);
    if (page === undefined) return tab; // frozen, so nobody has gone to another page there
    // Without an answer it can only be the page that goToSourcePage opened and that still loads.
    if (!page) return !source.loadedAt && tab.status === 'loading' ? tab : null;
    const isSame = page.loadedAt === source.loadedAt || // its address can change as it scrolls
        withoutHash(page.url) === withoutHash(source.url);
    return isSame ? tab : null;
}

async function showTab({ id, windowId }) {
    await browser.tabs.update(id, { active: true });
    await browser.windows?.update(windowId, { focused: true });
}

/** Wait until a page that loads, or that loads again now that its tab is shown, can take a player. */
async function untilPageAnswers(tabId) {
    const end = Date.now() + PAGE_LOAD_TIMEOUT_MS;
    while (!await pageInTab(tabId) && Date.now() < end) {
        await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
}

/** Open an address in a normal window, and that of a private page in a private one. */
async function openPage(url, windowId, isPrivate) {
    if (!browser.windows?.getAll) {
        if (isPrivate) throw new Error('No private window available');
        return browser.tabs.create({ url });
    }
    const windows = (await browser.windows.getAll({ windowTypes: ['normal'] }))
        .filter(({ incognito }) => incognito === isPrivate);
    const target = windows.find(({ id }) => id === windowId) || windows[0];
    if (target) return browser.tabs.create({ url, windowId: target.id });
    const created = await browser.windows.create({ url, ...(isPrivate && { incognito: true }) });
    return created.tabs[0];
}

/**
 * Show the page that the reading in a player window came from. Opens its address again
 * only if no tab shows it any more. Resolves to where the page is now, or to null.
 */
async function goToSourcePage(source, sender) {
    if (!isPlayer(sender)) return null;
    try {
        const open = await sourceTab(source);
        const tab = open || await openPage(source.url, source.windowId, sender.tab.incognito === true);
        await showTab(tab);
        const place = { tabId: tab.id, windowId: tab.windowId };
        return open ? { ...source, ...place } : { url: source.url, ...place };
    } catch (error) {
        console.warn('Cannot show the page', error);
        return null;
    }
}

/** Hand the session of a player window back to the page that it came from. */
async function movePlayerToPage({ session, source }, sender) {
    if (!isPlayer(sender)) return { success: false };
    const tab = await sourceTab(source);
    if (!tab) return { success: false, reason: 'gone' };
    if (await answerInTime(hasPlayer(tab))) return { success: false, reason: 'busy' };
    const sessionId = crypto.randomUUID();
    await showTab(tab); // first, because a hidden page may not start to play
    if (tab.discarded || tab.status === 'loading') await untilPageAnswers(tab.id);
    const result = await handOver(returnedSessionKey(tab.id, sessionId), session,
        () => showPlayerInTab(tab.id, 'popup', { sessionId }));
    // The window says what went wrong, so it has to be seen.
    if (!result.success) await showTab(sender.tab).catch(() => {});
    return result;
}

const returnedSessionKey = (tabId, sessionId) => `playerInPage:${tabId}:${sessionId}`;

/** In Firefox a player in a webpage cannot read session storage itself. */
async function takeForPlayer(key, sender) {
    if (!isPlayer(sender)) return null;
    const { [key]: value } = await browser.storage.session.get(key);
    await browser.storage.session.remove(key);
    return value || null;
}

/** What each message does. Its answer goes back to the sender. */
const MESSAGE_HANDLERS = {
    async REQUEST_TTS(request, sender) {
        if (!request.text || !sender.tab) return;
        // Without the tabs permission, the tab itself may come without its URL.
        await handleTtsAction({ ...sender.tab, url: sender.tab.url || sender.url },
            "send-to-kokoro", request.text, request.content);
    },
    // Extension pages only: a content script must not open players in other tabs.
    async SHOW_PLAYER_IN_TAB(request, sender) {
        if (sender?.tab) return undefined;
        try {
            await showReadingInTab(request.tabId, 'popup', request.reading);
            return { success: true };
        } catch (error) {
            return { success: false, error: String(error?.message || error) };
        }
    },
    SAVE_ARTICLE: (request, sender) => (sender?.tab ? undefined :
        saveArticleOfActiveTab(request.queue === true ? 'queued' : 'saved')),
    PLAYER_STARTED: (request, sender) => (sender?.tab ? setActivePlayer(sender) : undefined),
    MOVE_PLAYER_TO_WINDOW: (request, sender) => movePlayerToWindow(request.session, sender),
    MOVE_PLAYER_TO_PAGE: (request, sender) => movePlayerToPage(request, sender),
    TAKE_RETURNED_SESSION: (request, sender) =>
        takeForPlayer(returnedSessionKey(sender.tab?.id, request.id), sender),
    TAKE_READING: (request, sender) =>
        takeForPlayer(readingKeyPrefix(sender.tab?.id) + request.id, sender),
    GO_TO_SOURCE_PAGE: (request, sender) => goToSourcePage(request.source, sender),
    GET_TTS_BACKEND_CAPABILITIES: (request) => ttsBackendCapabilitiesResponse(request),
    CANCEL_FETCH_TTS_AUDIO: (request) => cancelTtsFetch(request.requestId),
    FETCH_TTS_AUDIO: (request) => withWorkerAlive(() => fetchTtsAudio(request)),
    SAVE_FILE: (request, sender) => withWorkerAlive(() => saveFileForPlayer(request, sender)),
    CANCEL_SAVE_FILE: (request, sender) => {
        if (isPlayer(sender)) savesForPlayers.get(request.id)?.();
    },
};

browser.runtime.onMessage.addListener(async (request, sender) => (
    Object.hasOwn(MESSAGE_HANDLERS, request.action)
        ? MESSAGE_HANDLERS[request.action](request, sender) : undefined));


function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });
}

/**
 * Prefer a real body stream so firstBodyByteMs is time-to-first-byte from
 * `started`. Fall back to blob() without inventing a first-byte value.
 * Callers must not label this as decoded/playable TTFA.
 */
async function readTtsResponseAsDataUrl(response, started, signal = null) {
    const type = response.headers?.get?.('Content-Type') || 'audio/mpeg';
    const stream = response.body;
    if (stream && typeof stream.getReader === 'function') {
        const reader = stream.getReader();
        const chunks = [];
        let firstBodyByteMs = null;
        const cancelReader = () => {
            try { reader.cancel(); } catch (_) { /* ignore */ }
        };
        if (signal?.aborted) {
            cancelReader();
            throw new DOMException('Aborted', 'AbortError');
        }
        const onAbort = () => cancelReader();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            while (true) {
                if (signal?.aborted) {
                    throw new DOMException('Aborted', 'AbortError');
                }
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                    if (firstBodyByteMs === null) {
                        firstBodyByteMs = performance.now() - started;
                    }
                    chunks.push(value);
                }
            }
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
        const blob = new Blob(chunks, { type });
        return { dataUrl: await blobToDataUrl(blob), firstBodyByteMs };
    }
    if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
    }
    const blob = await response.blob();
    return { dataUrl: await blobToDataUrl(blob), firstBodyByteMs: null };
}

function prefersBlobDownloadUrl() {
    // Firefox accepts blob: from the background script. Chromium MV3 service
    // workers expose createObjectURL, but downloads.download rejects blob: —
    // use a data: URL there instead (live dual: Chromium needs data:, Firefox
    // needs blob:; always-data: failed Firefox download honor).
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
    return /firefox/i.test(ua) && typeof URL.createObjectURL === 'function';
}

async function downloadFastApiMp3(blob, filename) {
    // Chromium SW: data: URL. Firefox: blob: — but downloads.download resolves
    // when the download *starts*, so keep the blob pinned until onChanged
    // reports complete/interrupted (same pattern as overlay downloadPinnedSentence).
    if (!prefersBlobDownloadUrl()) {
        const dataUrl = await blobToDataUrl(blob);
        await browser.downloads.download({
            url: dataUrl,
            filename: filename,
            saveAs: false
        });
        return;
    }
    const url = URL.createObjectURL(blob);
    const release = () => {
        try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
    };
    const events = browser.downloads.onChanged;
    if (!events?.addListener || !events?.removeListener) {
        try {
            await browser.downloads.download({
                url: url, filename: filename, saveAs: false,
            });
        } finally {
            release();
        }
        return;
    }
    let downloadId = null;
    let finished = false;
    const earlyTerminals = new Set();
    const finish = () => {
        if (finished) return;
        finished = true;
        events.removeListener(onChanged);
        release();
    };
    const onChanged = delta => {
        if (!['complete', 'interrupted'].includes(delta.state?.current)) return;
        if (downloadId === null) earlyTerminals.add(delta.id);
        else if (delta.id === downloadId) finish();
    };
    try {
        events.addListener(onChanged);
        downloadId = await browser.downloads.download({
            url: url, filename: filename, saveAs: false,
        });
        if (earlyTerminals.has(downloadId)) finish();
    } catch (error) {
        finish();
        throw error;
    }
}

/** Files being saved for players in webpages, and how to stop each of them. */
const savesForPlayers = new Map();

/**
 * Save a file for a player in a Firefox webpage, which has no downloads API.
 * The answer comes when the download has ended.
 */
async function saveFileForPlayer({ id, blob, filename, saveAs }, sender) {
    if (!isPlayer(sender) || !(blob instanceof Blob)) return undefined;
    const url = URL.createObjectURL(blob);
    const endStates = new Map();
    let downloadId = null;
    let cancelled = false;
    let end;
    const ended = new Promise((resolve) => { end = resolve; });
    const onChanged = ({ id: changedId, state }) => {
        if (!['complete', 'interrupted'].includes(state?.current)) return;
        endStates.set(changedId, state.current); // can come before the id does
        if (changedId === downloadId) end();
    };
    const stop = () => browser.downloads.cancel(downloadId).catch(() => {});
    savesForPlayers.set(id, () => {
        cancelled = true;
        if (downloadId !== null) void stop();
    });
    browser.downloads.onChanged.addListener(onChanged);
    try {
        downloadId = await browser.downloads.download({
            url, filename, saveAs: saveAs === true,
            ...(sender.tab.incognito ? { incognito: true } : {}),
        });
        if (cancelled) void stop(); // while the Save As window was open
        if (!endStates.has(downloadId)) await ended;
        return { state: endStates.get(downloadId) };
    } catch (error) {
        return { state: 'interrupted', error: String(error?.message || error) };
    } finally {
        browser.downloads.onChanged.removeListener(onChanged);
        URL.revokeObjectURL(url);
        savesForPlayers.delete(id);
    }
}

// Do not confuse an ordinary website's /reader.html with our extension tab.
function isReaderTabUrl(url) {
    const readerUrl = browser.runtime.getURL('reader.html');
    return typeof url === 'string' &&
        (url === readerUrl || url.startsWith(readerUrl + '?') || url.startsWith(readerUrl + '#'));
}

async function activeTab() {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
}

async function handleReadArticleShortcut() {
    const tab = await activeTab();
    if (!tab) return;
    if (isReaderTabUrl(tab.url || '')) {
        console.log("Shortcut disabled on reader page.");
        return;
    }
    if (await hasPlayer(tab)) {
        console.log("Player already active, ignoring shortcut.");
        return;
    }
    await handleTtsAction(tab, "read-article");
}

async function hasPlayer(tab) {
    try {
        const response = await browser.tabs.sendMessage(tab.id, { action: "CHECK_PLAYER_ACTIVE" });
        return response?.active === true;
    } catch (_) {
        return false; // no content script there
    }
}

async function handleNavShortcut(command) {
    const direction = command === "nav-next" ? "NAV_NEXT" : "NAV_PREV";
    if (await commandActivePlayer(direction)) return;
    const tab = await activeTab();
    if (!tab) return;
    if (isReaderTabUrl(tab.url)) {
        // Extension reader pages have no content script. Broadcast within
        // the extension; each reader checks its own tab ID before forwarding.
        try {
            await browser.runtime.sendMessage({
                action: 'KOKORO_READER_NAV', tabId: tab.id, direction,
            });
        } catch (err) {
            console.log("Reader navigation shortcut unavailable:", err);
        }
        return;
    }
    browser.tabs.sendMessage(tab.id, { action: direction }).catch(err => {
        // Preserve existing webpage overlay navigation.
        console.log("Navigation command failed (player might be closed):", err);
    });
}

async function handleCloseOverlayShortcut() {
    const tab = await activeTab();
    // The player in front of the user comes first.
    if (tab && await hasPlayer(tab)) {
        browser.tabs.sendMessage(tab.id, { action: "REMOVE_PLAYER" }).catch(() => { });
        return;
    }
    await commandActivePlayer('CLOSE');
}

browser.commands.onCommand.addListener(async (command) => {
    if (command === "read-article") return handleReadArticleShortcut();
    if (command === "open-reader") return browser.tabs.create({ url: 'reader.html' });
    if (command === "nav-next" || command === "nav-prev") return handleNavShortcut(command);
    if (command === "close-overlay") return handleCloseOverlayShortcut();
});

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        checkApiStatus,
        applyToolbarStatus,
        probeLocalToolbarStatus,
        probeFastApiToolbarStatus,
        syncToolbarAlarm,
        ToolbarStatus,
    };
}
