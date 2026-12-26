/** Activate a settings tab (ARIA tablist) and optionally move focus (#194 item 9). */
function activatePopupTab(tabEl, { focus = true } = {}) {
    if (!tabEl || !tabEl.dataset || !tabEl.dataset.tab) return;
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    const panelId = tabEl.dataset.tab;
    tabs.forEach((tab) => {
        const selected = tab === tabEl;
        tab.classList.toggle('active', selected);
        tab.setAttribute('aria-selected', selected ? 'true' : 'false');
        tab.tabIndex = selected ? 0 : -1;
    });
    document.querySelectorAll('[role="tabpanel"]').forEach((panel) => {
        const selected = panel.id === panelId;
        panel.classList.toggle('active', selected);
        panel.hidden = !selected;
    });
    if (focus) tabEl.focus();
}

function syncThemeToggleLabel() {
    const toggle = document.getElementById('theme-toggle');
    if (!toggle) return;
    const isDark = document.documentElement.classList.contains('dark-theme');
    toggle.setAttribute('aria-label', isDark ? 'Switch to light theme' : 'Switch to dark theme');
    toggle.title = isDark ? 'Switch to light theme' : 'Switch to dark theme';
}

// Tab switching (click + arrow keys)
document.querySelectorAll('[role="tab"]').forEach((tab) => {
    tab.addEventListener('click', () => activatePopupTab(tab));
    tab.addEventListener('keydown', (event) => {
        const tabs = [...document.querySelectorAll('[role="tab"]')];
        const index = tabs.indexOf(tab);
        if (index < 0) return;
        let next = null;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
            next = tabs[(index + 1) % tabs.length];
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
            next = tabs[(index - 1 + tabs.length) % tabs.length];
        } else if (event.key === 'Home') {
            next = tabs[0];
        } else if (event.key === 'End') {
            next = tabs[tabs.length - 1];
        }
        if (!next) return;
        event.preventDefault();
        activatePopupTab(next);
    });
});

// Save/Load Logic
// Loopback URLs covered by the default host permissions, which are http: only.
const isLocalhost = (url) => {
    try {
        const u = new URL(url);
        return u.protocol === 'http:' &&
            (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    } catch {
        return false;
    }
};

/** Normalize API URL the same way Save does (protocol + trailing slash). */
function normalizeApiUrl(raw) {
    let apiUrl = (raw || '').trim();
    if (apiUrl) {
        if (!/^https?:\/\//i.test(apiUrl)) {
            apiUrl = `http://${apiUrl}`;
        }
        if (!apiUrl.endsWith('/')) {
            apiUrl += '/';
        }
    }
    return apiUrl;
}

/**
 * A reusable API key sent over plaintext HTTP to a non-loopback host is
 * observable and replayable by network observers, so that pair requires
 * HTTPS. Loopback HTTP keeps working for the default local server.
 * A key that no request can have, whatever the address, is a problem too (#428).
 * @returns {string|null} error message, or null when the pair is fine
 */
function apiKeyUrlProblem(apiUrl, apiKey) {
    const key = (apiKey || '').trim();
    if (!key) return null;
    if (!globalThis.KokoroTtsProviders.isPlainApiKey(key)) {
        return 'The API key has a character that a key cannot have, such as a long dash, ' +
            'a curly quotation mark or an accented letter. Check the key.';
    }
    try {
        new URL(apiUrl);
    } catch {
        // Malformed URL — let the probe surface that error instead.
        return null;
    }
    if (globalThis.KokoroTtsProviders.canSendApiKey(apiUrl)) return null;
    return 'The API key needs HTTPS: use an https:// address for this server, ' +
        'or clear the API key for plain HTTP.';
}

/** Read the settings form into a storage-shaped object (without the server pair). */
function readPopupFormSettings() {
    return {
        mode: document.querySelector('input[name="mode"]:checked').value,
        ttsBackend: selectedBackendValue(),
        defaultSpeed: document.getElementById('defaultSpeed').value,
        defaultVolume: document.getElementById('defaultVolume').value,
        autoScroll: document.getElementById('autoScroll').checked,
        highlightOnPage: document.getElementById('highlightOnPage').checked,
        highlightWords: document.getElementById('highlightWords').checked,
        autoplayReader: document.getElementById('autoplayReader').checked,
        continuousReader: document.getElementById('continuousReader').checked,
        structurePauses: document.getElementById('structurePauses').value,
        showFloatingButton: document.getElementById('showFloatingButton').checked,
        normalizationOptions: readNormalizationOptionsFromForm(),
        skipRules: readSkipRulesFromForm(),
        theme: document.documentElement.classList.contains('dark-theme') ? 'dark' : 'light',
    };
}

/**
 * Commit the normalized URL + key pair into `settings`, echoing both fields.
 * A key over plain HTTP to a non-loopback host leaks to observers, so the pair
 * is not stored: this announces the explanation and returns a rejection result
 * instead. Returns null when the pair is committed.
 * @returns {{ ok: boolean, error: boolean, apiKeyUrlProblem: string }|null}
 */
function commitServerSettings(settings) {
    const apiUrlInput = document.getElementById('apiUrl');
    settings.apiUrl = normalizeApiUrl(apiUrlInput.value);
    apiUrlInput.value = settings.apiUrl;
    // The key is committed with the URL: probes and playback use the stored pair.
    const apiKeyInput = document.getElementById('apiKey');
    settings.apiKey = (apiKeyInput.value || '').trim();
    apiKeyInput.value = settings.apiKey;
    const problem = apiKeyUrlProblem(settings.apiUrl, settings.apiKey);
    if (!problem) return null;
    announceStatusToast('Error: ' + problem, {
        color: 'var(--status-error)',
    });
    return { ok: false, error: true, apiKeyUrlProblem: problem };
}

// Loaded via popup.html before this script (Jest assigns KokoroBackendDisclosure).
const BackendDisclosure = globalThis.KokoroBackendDisclosure;
if (!BackendDisclosure) {
    throw new Error('KokoroBackendDisclosure required (load backend-disclosure.js first)');
}

const LocalVoice = globalThis.KokoroLocalVoiceMixing || {
    DEFAULT_MEDIAPIPE_VOICE: 'af_heart',
    DEFAULT_LOCAL_VOICE: 'af_heart',
    ONNX_FIXED_VOICE_ASSET: 'voices/af.bin',
    ONNX_VOICE_ASSETS: ['voices/af.bin', 'voices/af_bella.bin'],
    normalizeLocalVoiceId: (value) => {
        if (typeof value !== 'string') return 'af_heart';
        const trimmed = value.trim().toLowerCase();
        return /^[a-z]{2}_[a-z]+$/.test(trimmed) ? trimmed : 'af_heart';
    },
    normalizeOnnxVoiceAsset: (value) => {
        const allowed = ['voices/af.bin', 'voices/af_bella.bin'];
        return allowed.includes(value) ? value : 'voices/af.bin';
    },
    isLocalBackend: (backend) => backend === 'mediapipe' || backend === 'onnx',
    mediaPipeVoiceFromSettings: (settings) => {
        const source = settings && typeof settings === 'object' ? settings : {};
        if (typeof source.mediaPipeVoice === 'string' && source.mediaPipeVoice.trim()) {
            return LocalVoice.normalizeLocalVoiceId(source.mediaPipeVoice);
        }
        return LocalVoice.normalizeLocalVoiceId(source.localVoice);
    },
    onnxVoiceAssetFromSettings: (settings) => LocalVoice.normalizeOnnxVoiceAsset(
        settings && settings.onnxVoiceAsset),
    localVoiceLimitationNote: () => '',
};

// Loaded via popup.html (Jest assigns KokoroPronunciationDictionary).
const PronunciationDict = globalThis.KokoroPronunciationDictionary;
if (!PronunciationDict) {
    throw new Error('KokoroPronunciationDictionary required (load pronunciation-dictionary.js first)');
}

const SiteProfiles = globalThis.KokoroSiteProfiles;
if (!SiteProfiles) {
    throw new Error('KokoroSiteProfiles required (load site-profiles.js first)');
}

// Loaded via popup.html (Jest assigns both).
const VoicePresets = globalThis.KokoroVoicePresets;
const VoicePreview = globalThis.KokoroVoicePreview;
if (!VoicePresets || !VoicePreview) {
    throw new Error('Load voice-presets.js and voice-preview.js before popup.js');
}

/** In-memory pronunciation rules (#200); persisted under customPronunciations. */
let pronunciationRules = [];

/** Sticky banner after a failed local-backend switch (#194 item 3). */
let stickyLocalSetupFailure = null;
/** Soft warning when a saved local backend is selected but models are missing. */
let localActiveSetupIssue = null;
/** Invalidates in-flight soft probes when the user switches backends. */
let localSetupHealthVersion = 0;
/** Last committed MediaPipe voice — restore when an advanced draft is discarded. */
let mediaPipeVoiceBaseline = (LocalVoice.DEFAULT_MEDIAPIPE_VOICE || 'af_heart');

function setLocalSetupBanner({ message, showCta, tone }) {
    const banner = document.getElementById('localSetupBanner');
    const msg = document.getElementById('localSetupMessage');
    const cta = document.getElementById('localSetupOpenTest');
    if (!banner || !msg) return;
    banner.hidden = false;
    banner.classList.toggle('setup-banner-error', tone === 'error');
    banner.classList.toggle('setup-banner-ok', tone === 'ok');
    msg.textContent = message || '';
    if (cta) cta.hidden = !showCta;
}

function hideLocalSetupBanner() {
    const banner = document.getElementById('localSetupBanner');
    if (banner) banner.hidden = true;
}

/**
 * Hide FastAPI-only chrome for local backends and drive empty-state banner (#194 1+3).
 */
function syncServerOnlyChrome(backend) {
    const local = LocalVoice.isLocalBackend(backend);
    const server = document.getElementById('serverSettings');
    const mode = document.getElementById('playbackModeSection');
    if (server) server.hidden = local;
    if (mode) mode.hidden = local;
    // Sticky failed-switch errors win over active-backend guidance, including
    // when revert restores another local backend (e.g. ONNX fail → MediaPipe).
    // If the restored local backend also needs setup, keep that warning too.
    if (stickyLocalSetupFailure) {
        const message = (local && localActiveSetupIssue)
            ? stickyLocalSetupFailure + ' ' + localActiveSetupIssue
            : stickyLocalSetupFailure;
        setLocalSetupBanner({
            message,
            showCta: true,
            tone: 'error',
        });
        return;
    }
    if (!local) {
        hideLocalSetupBanner();
        return;
    }
    if (localActiveSetupIssue) {
        setLocalSetupBanner({
            message: localActiveSetupIssue,
            showCta: true,
            tone: 'error',
        });
        return;
    }
    setLocalSetupBanner({
        message: (backend === 'onnx' ? 'ONNX' : 'MediaPipe') +
            ' is active on-device. Download, repair, or compare models on Test TTS backends.',
        showCta: true,
        tone: 'ok',
    });
}

/**
 * Soft empty-state probe for an already-selected local backend (does not revert).
 * Ignores results if the user switched backends while validation awaited.
 */
async function refreshLocalSetupHealth(backend) {
    const version = ++localSetupHealthVersion;
    const stillCurrent = () => version === localSetupHealthVersion &&
        selectedBackendValue() === backend;
    if (!LocalVoice.isLocalBackend(backend)) {
        localActiveSetupIssue = null;
        return;
    }
    try {
        await validateSelectedLocalBackend(backend);
        if (!stillCurrent()) return;
        localActiveSetupIssue = null;
    } catch (error) {
        if (!stillCurrent()) return;
        const label = backend === 'onnx' ? 'ONNX' : 'MediaPipe';
        localActiveSetupIssue = label + ' needs setup: ' + String(error.message || error) +
            ' Open Test TTS backends to download, repair, and retest.';
    }
    if (!stillCurrent()) return;
    syncServerOnlyChrome(backend);
}

/**
 * FastAPI keeps the weighted mixer. MediaPipe shows an editable voice ID.
 * ONNX shows a catalogued voice-asset select (#60 voice-change).
 * Server mix, MediaPipe voice, and ONNX asset prefs are stored separately.
 */
function syncVoiceUiForBackend(backend) {
    const mixer = document.getElementById('voiceMixerContainer');
    const mediaPipeBox = document.getElementById('mediaPipeVoiceContainer');
    const onnxBox = document.getElementById('onnxVoiceContainer');
    const note = document.getElementById('localVoiceNote');
    const label = document.getElementById('voiceSectionLabel');
    const isMediaPipe = backend === 'mediapipe';
    const isOnnx = backend === 'onnx';
    const local = LocalVoice.isLocalBackend(backend);
    if (mixer) mixer.hidden = local;
    if (mediaPipeBox) mediaPipeBox.hidden = !isMediaPipe;
    if (onnxBox) onnxBox.hidden = !isOnnx;
    if (label) {
        if (isMediaPipe) label.textContent = 'MediaPipe voice';
        else if (isOnnx) label.textContent = 'ONNX voice';
        else label.textContent = 'Voice mixer';
    }
    if (note) {
        note.hidden = !local;
        note.textContent = local ? LocalVoice.localVoiceLimitationNote(backend) : '';
    }
    syncServerOnlyChrome(backend);
}

/**
 * Optional host-permission origin pattern for a non-local API URL.
 * @returns {{ origin: string|null, invalidUrl: boolean }}
 */
function hostPermissionOriginInfo(apiUrl) {
    if (!apiUrl || isLocalhost(apiUrl)) {
        return { origin: null, invalidUrl: false };
    }
    try {
        const { origin, protocol, hostname } = new URL(apiUrl);
        // Firefox accepts a match pattern with a port, but it never matches.
        const isFirefox = browser.runtime.getURL('/').startsWith('moz-extension:');
        const base = isFirefox ? `${protocol}//${hostname}` : origin;
        return { origin: `${base}/*`, invalidUrl: false };
    } catch {
        return { origin: null, invalidUrl: true };
    }
}

/**
 * Start permissions.request() synchronously (Firefox user-gesture).
 * Call from click handlers before any await. Do not await contains() first.
 * @returns {Promise<boolean>|null}
 */
function beginHostPermissionRequest(apiUrl) {
    const { origin, invalidUrl } = hostPermissionOriginInfo(apiUrl);
    if (invalidUrl || !origin) {
        return null;
    }
    return browser.permissions.request({ origins: [origin] });
}

function applyPermissionDeniedUI() {
    availableVoices = [];
    voiceFetchStatus = {
        kind: 'permission',
        message: messageForKind('permission'),
    };
    setApiStatusUI('permission', messageForKind('permission'), {
        showRetry: true,
    });
}

// --- Voice Mixer Logic ---
let currentVoices = [];
let availableVoices = [];
/** What the server says about the quality of its voices, by ID. */
let voiceQualities = new Map();
/** @type {{ kind: string, message: string }} */
let voiceFetchStatus = { kind: 'idle', message: '' };
/** @type {{ kind: string, message: string }} */
let connectionStatus = { kind: 'idle', message: '' };
/** Monotonic token so only the latest refresh applies UI/voice results. */
let refreshGeneration = 0;
/** @type {AbortController|null} */
let activeRefreshAbort = null;

function setApiStatusUI(kind, message, { showRetry = true } = {}) {
    const row = document.getElementById('apiStatusRow');
    const statusEl = document.getElementById('apiStatus');
    const retryBtn = document.getElementById('retryApi');
    if (!row || !statusEl) return;

    connectionStatus = { kind, message };

    if (kind === 'idle') {
        statusEl.textContent = message || '';
        statusEl.className = 'note mt-2';
        // Neutral idle can keep Retry visible (e.g. URL edited mid-probe).
        if (showRetry) {
            row.style.display = 'flex';
            if (retryBtn) retryBtn.style.display = 'inline-block';
        } else {
            row.style.display = 'none';
            if (retryBtn) retryBtn.style.display = 'none';
        }
        return;
    }

    row.style.display = 'flex';
    statusEl.textContent = message;
    statusEl.className = 'note mt-2';
    if (kind === 'ok') {
        statusEl.classList.add('api-status-success');
    } else if (kind === 'checking') {
        statusEl.classList.add('api-status-checking');
    } else {
        statusEl.classList.add('api-status-error');
    }

    if (retryBtn) {
        const hideRetry = kind === 'ok' || kind === 'checking' || !showRetry;
        retryBtn.style.display = hideRetry ? 'none' : 'inline-block';
    }
}

/**
 * Probe connection and refresh voice list. Settings UI always remains usable.
 * Newer calls abort/supersede in-flight work so stale URLs cannot overwrite status.
 *
 * @param {object} [options]
 * @param {Promise<boolean>|null} [options.permissionRequestPromise]
 *   Pending result of permissions.request() started synchronously in a click
 *   handler (Save/Retry). When omitted, only permissions.contains() is used
 *   (reopen / probe without user gesture). Never call request() here after awaits.
 */
async function refreshBackendStatus(apiUrl, {
    hideOkAfterMs = 0,
    timeoutMs,
    permissionRequestPromise = null,
    apiKey,
} = {}) {
    const generation = ++refreshGeneration;
    const requestedUrl = apiUrl;
    // Probes must use the same key as playback; default to the stored one.
    let requestApiKey = apiKey;

    if (activeRefreshAbort) {
        try {
            activeRefreshAbort.abort();
        } catch (_) {
            /* ignore */
        }
    }
    const controller = new AbortController();
    activeRefreshAbort = controller;

    setApiStatusUI('checking', messageForKind('checking'), { showRetry: false });

    const isLatestGeneration = () => generation === refreshGeneration;
    const urlMatchesRequest = () => {
        const el = document.getElementById('apiUrl');
        return !!el && el.value === requestedUrl;
    };
    /** False once the key field holds another key than the one that is checked. */
    const keyMatchesRequest = () => requestApiKey === undefined ||
        document.getElementById('apiKey').value.trim() === requestApiKey;

    /**
     * @returns {boolean} true if caller should discard results and return
     * - Superseded generation: discard silently (newer refresh owns UI)
     * - Latest gen but URL or key edited without Save/Retry: clear stuck Checking, show Retry
     */
    const shouldDiscardResults = () => {
        if (!isLatestGeneration()) {
            return true;
        }
        if (!urlMatchesRequest() || !keyMatchesRequest()) {
            setApiStatusUI('idle', '', { showRetry: true });
            return true;
        }
        return false;
    };

    try {
        // Non-local hosts need optional host permission — do not mislabel as unreachable.
        const { origin, invalidUrl } = hostPermissionOriginInfo(requestedUrl);
        if (invalidUrl) {
            // Malformed URL — let the probe surface the error (not a permission issue).
        } else if (origin) {
            let hasPerm = false;
            if (permissionRequestPromise) {
                try {
                    hasPerm = await permissionRequestPromise;
                } catch (_) {
                    // Rejected request (e.g. lost user gesture) → permission state.
                    hasPerm = false;
                }
            } else {
                try {
                    hasPerm = await browser.permissions.contains({ origins: [origin] });
                } catch (_) {
                    // Permission API failure — not a URL parse error; skip probe.
                    hasPerm = false;
                }
            }
            if (shouldDiscardResults()) return;
            if (!hasPerm) {
                applyPermissionDeniedUI();
                return;
            }
        }

        if (requestApiKey === undefined) {
            try {
                // Both at once: the key may belong to a server saved elsewhere meanwhile.
                const stored = await browser.storage.sync.get({
                    apiUrl: POPUP_SYNC_DEFAULTS.apiUrl, apiKey: '',
                });
                requestApiKey = normalizeApiUrl(stored.apiUrl) === normalizeApiUrl(requestedUrl)
                    ? stored.apiKey : '';
            } catch (_) {
                requestApiKey = '';
            }
        }

        const requestOpts = { signal: controller.signal, timeoutMs, apiKey: requestApiKey };
        const probe = await probeApiConnection(requestedUrl, fetch, requestOpts);
        if (shouldDiscardResults() || probe.aborted) return;

        const voicesResult = await fetchNormalizedVoices(requestedUrl, fetch, requestOpts);
        if (shouldDiscardResults()) return;

        const resolved = resolveBackendStatus(probe, voicesResult);
        availableVoices = resolved.voices;
        voiceQualities = voicesResult.qualities || new Map();
        document.getElementById('voiceSortRow').hidden = voiceQualities.size === 0;
        voiceFetchStatus = {
            kind: voicesResult.kind,
            message: voicesResult.message || '',
        };
        setApiStatusUI(resolved.kind, resolved.message, { showRetry: resolved.showRetry });

        if (resolved.kind === 'ok' && hideOkAfterMs > 0) {
            setTimeout(() => {
                if (generation === refreshGeneration && connectionStatus.kind === 'ok') {
                    setApiStatusUI('idle', '', { showRetry: false });
                }
            }, hideOkAfterMs);
        }
    } catch (e) {
        if (shouldDiscardResults() || (e && e.name === 'AbortError')) {
            return;
        }
        console.error('Backend status refresh failed:', e);
        const kind = classifyApiFailure(e);
        availableVoices = [];
        voiceFetchStatus = { kind, message: messageForKind(kind, 'API') };
        setApiStatusUI(kind, voiceFetchStatus.message);
    } finally {
        if (generation === refreshGeneration && activeRefreshAbort === controller) {
            activeRefreshAbort = null;
        }
    }
}

/**
 * Parses a voice string into an array of voice objects.
 * Format: "voice1(weight1)+voice2(weight2)"
 */
function parseVoiceString(str) {
    if (!str) return [];

    // Check if it's a simple single voice without weight
    if (!str.includes('+') && !str.includes('(')) {
        return [{ id: str.trim(), weight: 1.0 }];
    }

    const parts = str.split('+');
    return parts.map(part => {
        const match = part.match(/([^(]+)\(([^)]+)\)/);
        if (match) {
            let weight = parseFloat(match[2]);
            // Legacy conversion: if weight is > 1 (e.g. 5), treat it as 0.5
            if (weight > 1) {
                weight = weight / 10;
            }
            return {
                id: match[1].trim(),
                weight: weight
            };
        } else {
            return { id: part.trim(), weight: 1.0 };
        }
    }).filter(v => v.id);
}

/**
 * Serializes an array of voice objects into a string.
 */
function serializeVoiceString(voices) {
    if (!voices || voices.length === 0) return '';
    // If only one voice, send it without weight to avoid API errors
    if (voices.length === 1) return voices[0].id;
    // Always use the format voice(weight) for consistency based on user request/screenshot
    return voices.map(v => `${v.id}(${v.weight})`).join('+');
}

/**
 * Renders the voice mixer UI.
 */
function renderVoiceMixer() {
    stopVoicePreview();
    const container = document.getElementById('selectedVoices');
    container.innerHTML = '';
    const languageNote = document.getElementById('voiceLanguageNote');
    languageNote.textContent = LocalVoice.mixedLanguageNote(currentVoices.map(({ id }) => id));
    languageNote.hidden = !languageNote.textContent;

    if (currentVoices.length === 0) {
        container.innerHTML = '<div class="note">No voices selected. Search above to add.</div>';
        return;
    }

    // Create the main bar
    const bar = document.createElement('div');
    bar.className = 'voice-mixer-bar';
    container.appendChild(bar);

    // Create a voice list for removal (optional, but good for UX)
    const list = document.createElement('div');
    list.className = 'voice-list mt-10';
    container.appendChild(list);

    const colors = ['#007bff', '#28a745', '#fd7e14', '#6f42c1', '#e83e8c', '#20c997', '#ffc107', '#17a2b8'];

    // Normalize weights to sum to 1.0 if they don't
    const totalWeight = currentVoices.reduce((sum, v) => sum + v.weight, 0);
    if (totalWeight > 0 && Math.abs(totalWeight - 1.0) > 0.001) {
        currentVoices.forEach(v => v.weight = v.weight / totalWeight);
    } else if (totalWeight === 0) {
        currentVoices.forEach(v => v.weight = 1.0 / currentVoices.length);
    }

    let cumulativePercent = 0;

    currentVoices.forEach((voice, index) => {
        const percent = voice.weight * 100;
        const segment = document.createElement('div');
        segment.className = 'voice-segment';
        segment.style.width = `${percent}%`;
        segment.style.backgroundColor = colors[index % colors.length];

        const label = document.createElement('div');
        label.className = 'voice-segment-label';
        label.textContent = voice.id;
        segment.appendChild(label);

        const percentLabel = document.createElement('div');
        percentLabel.className = 'voice-segment-percent';
        percentLabel.textContent = `${Math.round(percent)}%`;
        segment.appendChild(percentLabel);

        // Click to edit
        segment.addEventListener('click', (e) => {
            if (e.target.tagName === 'INPUT') return;
            showEditInput(segment, index);
        });

        bar.appendChild(segment);

        // Add handle if not the last segment
        if (index < currentVoices.length - 1) {
            cumulativePercent += percent;
            const handle = document.createElement('div');
            handle.className = 'voice-handle';
            handle.style.left = `${cumulativePercent}%`;

            handle.addEventListener('mousedown', (e) => {
                e.preventDefault();
                startDragging(index, handle, bar);
            });

            bar.appendChild(handle);
        }

        // Add to list for removal
        const row = document.createElement('div');
        row.className = 'voice-row';
        row.style.borderLeft = `4px solid ${colors[index % colors.length]}`;

        row.innerHTML = `
            <span class="voice-name"></span>
            <div class="voice-row-actions">
                <input type="number" class="voice-row-weight" value="${Math.round(percent)}" min="1" max="99">%
                <span class="remove-voice" title="Remove voice">&times;</span>
            </div>
        `;

        row.querySelector('.voice-name').textContent = voice.id; // any name that the server returns

        const rowInput = row.querySelector('.voice-row-weight');
        rowInput.addEventListener('change', (e) => {
            const newVal = parseInt(e.target.value);
            if (!isNaN(newVal) && newVal >= 1 && newVal <= 99) {
                updateVoiceWeight(index, newVal / 100);
            } else {
                renderVoiceMixer();
            }
        });

        row.querySelector('.remove-voice').addEventListener('click', () => {
            currentVoices.splice(index, 1);
            if (currentVoices.length > 0) {
                // Redistribute weight
                const remaining = 1.0 / currentVoices.length;
                currentVoices.forEach(v => v.weight = remaining);
            }
            renderVoiceMixer();
            saveOptions();
        });
        list.appendChild(row);
    });
}

function showEditInput(segment, index) {
    const label = segment.querySelector('.voice-segment-label');
    const oldText = label.textContent;
    const currentVal = Math.round(currentVoices[index].weight * 100);

    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'voice-edit-input';
    input.value = currentVal;
    input.min = 1;
    input.max = 99;

    label.innerHTML = '';
    label.appendChild(input);
    input.focus();
    input.select();

    const finishEdit = () => {
        const newVal = parseInt(input.value);
        if (!isNaN(newVal) && newVal >= 1 && newVal <= 99) {
            updateVoiceWeight(index, newVal / 100);
        } else {
            renderVoiceMixer();
        }
    };

    input.addEventListener('blur', finishEdit);
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') finishEdit();
        if (e.key === 'Escape') renderVoiceMixer();
    });
}

function updateVoiceWeight(index, newWeight) {
    const oldWeight = currentVoices[index].weight;
    const delta = newWeight - oldWeight;

    // Constraints
    const MIN_WEIGHT = 0.05;
    if (newWeight < MIN_WEIGHT) newWeight = MIN_WEIGHT;
    if (newWeight > 1.0 - (currentVoices.length - 1) * MIN_WEIGHT) {
        newWeight = 1.0 - (currentVoices.length - 1) * MIN_WEIGHT;
    }

    currentVoices[index].weight = newWeight;

    // Redistribute delta to others
    const others = currentVoices.filter((_, i) => i !== index);
    if (others.length > 0) {
        // Try to take from right first, then left (as requested)
        // For simplicity here, we distribute proportionally to others
        const actualDelta = newWeight - oldWeight;
        const othersTotal = others.reduce((sum, v) => sum + v.weight, 0);

        others.forEach(v => {
            v.weight -= (actualDelta * (v.weight / othersTotal));
            if (v.weight < MIN_WEIGHT) v.weight = MIN_WEIGHT;
        });

        // Final normalization to ensure sum is 1.0
        const finalTotal = currentVoices.reduce((sum, v) => sum + v.weight, 0);
        currentVoices.forEach(v => v.weight /= finalTotal);
    }

    renderVoiceMixer();
    saveOptions();
}

function startDragging(index, handle, bar) {
    const barRect = bar.getBoundingClientRect();
    const MIN_WIDTH_PERCENT = 5;

    const onMouseMove = (e) => {
        let mouseX = e.clientX - barRect.left;
        let percent = (mouseX / barRect.width) * 100;

        // Calculate limits based on adjacent segments
        let prevCumulative = 0;
        for (let i = 0; i < index; i++) {
            prevCumulative += currentVoices[i].weight * 100;
        }

        let nextWeight = currentVoices[index + 1].weight * 100;
        let currentWeight = currentVoices[index].weight * 100;

        // Handle position must be between (prevCumulative + min) and (prevCumulative + current + next - min)
        const minPos = prevCumulative + MIN_WIDTH_PERCENT;
        const maxPos = prevCumulative + currentWeight + nextWeight - MIN_WIDTH_PERCENT;

        if (percent < minPos) percent = minPos;
        if (percent > maxPos) percent = maxPos;

        // Update weights of index and index + 1
        const newCurrentWeight = (percent - prevCumulative);
        const newNextWeight = (currentWeight + nextWeight) - newCurrentWeight;

        currentVoices[index].weight = newCurrentWeight / 100;
        currentVoices[index + 1].weight = newNextWeight / 100;

        renderVoiceMixer();
    };

    const onMouseUp = () => {
        saveOptions(); // Autosave only on release
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
    };

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
}


async function validateSelectedMediaPipe() {
    // Enforce the test gate from both radio switching and generic settings
    // autosaves. A radio becomes checked before its async change handler ends.
    const { mediaPipeVariant } = await browser.storage.sync.get({ mediaPipeVariant: 'cpu' });
    const key = 'mediapipeValidatedRevision:' + mediaPipeVariant;
    const validated = await browser.storage.local.get({ [key]: null });
    if (!validated[key]) throw new Error('Test the installed model first.');
    const { manifestForVariant } = await import('./model-catalog.js');
    const { ModelDataStore } = await import('./model-data-store.js');
    const manifest = manifestForVariant('mediapipe', mediaPipeVariant);
    if (validated[key] !== manifest.revision) {
        throw new Error('The model revision changed. Repeat the local TTS test.');
    }
    const store = new ModelDataStore({
        origin: browser.runtime.getURL('/'), cacheStorage: caches,
        fetchImpl: fetch.bind(globalThis),
        responseClass: Response, streamClass: TransformStream,
    });
    if (!(await store.status(manifest)).ready) {
        throw new Error('The tested model is no longer installed.');
    }
}

function selectedOnnxVoiceAsset() {
    const value = document.getElementById('onnxVoiceAsset')?.value;
    return LocalVoice.normalizeOnnxVoiceAsset
        ? LocalVoice.normalizeOnnxVoiceAsset(value)
        : (LocalVoice.ONNX_FIXED_VOICE_ASSET || 'voices/af.bin');
}

// Only an installed, checksum-verified ONNX q8 model plus dictionary and a
// successful plain-English test can be activated. Revalidate this on all popup
// paths (including generic autosave) rather than trusting the checked radio.
async function validateSelectedOnnx(voiceAsset = selectedOnnxVoiceAsset()) {
    const key = 'onnxValidatedRevision:q8';
    const validated = await browser.storage.local.get({ [key]: null });
    if (!validated[key]) throw new Error('Test ONNX q8 with English text first.');

    const {
        listOnnxVoiceAssets, manifestForOnnxVoiceAsset, manifestForVariant,
        dictionaryManifest,
    } = await import('./model-catalog.js');
    const { ModelDataStore } = await import('./model-data-store.js');
    const model = manifestForVariant('onnx', 'q8');
    if (validated[key] !== model.revision) {
        throw new Error('The ONNX model revision changed. Repeat the English TTS test.');
    }
    const store = new ModelDataStore({
        origin: browser.runtime.getURL('/'), cacheStorage: caches,
        fetchImpl: fetch.bind(globalThis),
        responseClass: Response, streamClass: TransformStream,
    });
    const [modelState, dictionaryState] = await Promise.all([
        store.status(model), store.status(dictionaryManifest()),
    ]);
    if (!modelState.ready || !dictionaryState.ready) {
        throw new Error('ONNX q8 or the English dictionary is no longer installed. Repair and retest.');
    }
    // Optional catalog voices (e.g. af_bella) are separate downloads. Refuse to
    // persist a selection that would fail in OnnxKokoroProvider.loadEngine.
    const voiceEntry = listOnnxVoiceAssets().find(item => item.path === voiceAsset);
    if (voiceEntry?.voiceVariant) {
        const voiceManifest = manifestForOnnxVoiceAsset(voiceAsset);
        const voiceState = await store.status(voiceManifest);
        if (!voiceState.ready) {
            const totalBytes = voiceManifest.assets.reduce((sum, { bytes }) => sum + bytes, 0);
            const megabytes = (totalBytes / 1e6).toFixed(1);
            throw new Error('Selected ONNX voice is not installed. Download it (' + megabytes +
                ' MB) on the Test TTS backends page first.');
        }
    }
}

async function validateSelectedLocalBackend(backend, onnxVoiceAsset) {
    if (backend === 'mediapipe') return validateSelectedMediaPipe();
    if (backend === 'onnx') return validateSelectedOnnx(onnxVoiceAsset);
}

// All popup storage writes that include a backend choice share one ordered lane.
// Otherwise an earlier async local model validation can finish after a later radio
// change and overwrite the user's newer choice. Unrelated settings still save.
let backendSelectionVersion = 0;
let backendWriteTail = Promise.resolve();

function selectedBackendValue() {
    return document.querySelector('input[name="ttsBackend"]:checked')?.value;
}

/** The origin whose profile the form edits, or null while it edits the general settings. */
let editedSite = null;

/** Local copies are general settings, which open players follow. */
async function mirrorSettingsLocally(settings, site) {
    const local = site ? SiteProfiles.splitSettings(settings).general : settings;
    if (Object.keys(local).length > 0) await browser.storage.local.set(local);
}

/** While a site profile is edited, what it can hold is stored there, not in general. */
function persistPopupSettings(settings, requestedBackend, selectionVersion) {
    const site = editedSite;
    const pending = backendWriteTail.catch(() => {}).then(async () => {
        const current = { ...settings };
        if (Object.hasOwn(current, 'ttsBackend') &&
            (selectionVersion !== backendSelectionVersion ||
                selectedBackendValue() !== requestedBackend)) {
            delete current.ttsBackend;
        }
        // Drop a stale ONNX voice write if the select moved while validation awaited.
        if (Object.hasOwn(current, 'onnxVoiceAsset')) {
            const live = document.getElementById('onnxVoiceAsset');
            const normalized = LocalVoice.normalizeOnnxVoiceAsset
                ? LocalVoice.normalizeOnnxVoiceAsset(live ? live.value : '')
                : (LocalVoice.ONNX_FIXED_VOICE_ASSET || 'voices/af.bin');
            if (normalized !== current.onnxVoiceAsset) delete current.onnxVoiceAsset;
            else current.onnxVoiceAsset = normalized;
        }
        if (Object.keys(current).length === 0) return false;
        const { profile, general } = site
            ? SiteProfiles.splitSettings(current) : { profile: {}, general: current };
        if (Object.keys(profile).length > 0) {
            await changeSiteProfile(site, (saved) => saved && ({
                ...saved, settings: { ...saved.settings, ...profile },
            }));
        }
        if (Object.keys(general).length > 0) await browser.storage.sync.set(general);
        return Object.hasOwn(current, 'ttsBackend');
    });
    backendWriteTail = pending.catch(() => {});
    return pending;
}

let saveTimeout;
/** Grows when a preset fills in the form, so that older saves read it again. */
let voiceFormRevision = 0;

const SKIP_RULE_NAMES = ['citations', 'references', 'links', 'code', 'navigation'];

function readSkipRulesFromForm() {
    return Object.fromEntries(SKIP_RULE_NAMES.map((rule) => (
        [rule, document.getElementById('skip_' + rule).checked])));
}

function readNormalizationOptionsFromForm() {
    return {
        normalize: document.getElementById('norm_normalize').checked,
        unit_normalization: document.getElementById('norm_unit').checked,
        url_normalization: document.getElementById('norm_url').checked,
        email_normalization: document.getElementById('norm_email').checked,
        optional_pluralization_normalization: document.getElementById('norm_plural').checked,
        phone_normalization: document.getElementById('norm_phone').checked,
        replace_remaining_symbols: document.getElementById('norm_symbol').checked,
        remove_emoji: document.getElementById('norm_emoji').checked,
        caps_normalization: document.getElementById('norm_caps').checked,
    };
}

/** Keep FastAPI / MediaPipe / ONNX voice prefs on separate keys (#59). */
function attachVoicePreference(settings, ttsBackend) {
    if (ttsBackend === 'mediapipe') {
        const mediaPipeSelect = document.getElementById('mediaPipeVoice');
        // Read the committed select only — do not re-sync the advanced custom
        // draft field (incomplete typing would be wiped by quiet autosave).
        settings.mediaPipeVoice = LocalVoice.normalizeLocalVoiceId(
            mediaPipeSelect ? mediaPipeSelect.value : '');
        if (mediaPipeSelect) mediaPipeSelect.value = settings.mediaPipeVoice;
        return;
    }
    if (ttsBackend === 'onnx') {
        const onnxInput = document.getElementById('onnxVoiceAsset');
        const selected = onnxInput ? onnxInput.value : '';
        settings.onnxVoiceAsset = LocalVoice.normalizeOnnxVoiceAsset
            ? LocalVoice.normalizeOnnxVoiceAsset(selected)
            : (LocalVoice.ONNX_FIXED_VOICE_ASSET || 'voices/af.bin');
        if (onnxInput) onnxInput.value = settings.onnxVoiceAsset;
        return;
    }
    settings.voice = serializeVoiceString(currentVoices);
}

/** Announce into the always-present live region, then mirror the visible toast. */
function announceStatusToast(message, { color, hideAfterMs } = {}) {
    const live = document.getElementById('statusLive');
    const status = document.getElementById('status');
    if (live) {
        // Clear first so identical consecutive messages still fire an update.
        live.textContent = '';
        live.textContent = message;
    }
    if (!status) return;
    status.textContent = message;
    if (color) status.style.color = color;
    status.style.display = 'block';
    if (hideAfterMs) {
        setTimeout(() => {
            status.style.display = 'none';
            status.style.color = 'var(--status-success)';
        }, hideAfterMs);
    }
}

function showPermissionDeniedToast() {
    announceStatusToast('Permission denied for this URL.', {
        color: 'var(--status-error)',
        hideAfterMs: 3000,
    });
    applyPermissionDeniedUI();
}

function showSaveStatusToast(localValidationError, ttsBackend) {
    const message = localValidationError
        ? 'Other settings saved, but ' + (ttsBackend === 'onnx' ? 'ONNX' : 'MediaPipe') +
            ' was not activated: ' + String(localValidationError.message || localValidationError)
        : 'Settings saved.';
    announceStatusToast(message, {
        color: localValidationError ? 'var(--status-error)' : 'var(--status-success)',
        hideAfterMs: localValidationError ? 0 : 1500,
    });
}

async function resolveHostPermissionGranted(apiUrl, ttsBackend, permissionRequestPromise) {
    const { origin, invalidUrl } = hostPermissionOriginInfo(apiUrl);
    if (ttsBackend !== 'fastapi' || invalidUrl || !origin) return true;
    try {
        if (permissionRequestPromise) return await permissionRequestPromise;
        return await browser.permissions.contains({ origins: [origin] });
    } catch (_) {
        return false;
    }
}

/** Take back an ONNX voice choice, unless a preset has filled in the form since. */
async function showStoredOnnxVoice(formRevision) {
    const stored = await readFormSettings({
        onnxVoiceAsset: POPUP_SYNC_DEFAULTS.onnxVoiceAsset,
    });
    const onnxInput = document.getElementById('onnxVoiceAsset');
    if (!onnxInput || formRevision !== voiceFormRevision) return;
    onnxInput.value = LocalVoice.normalizeOnnxVoiceAsset
        ? LocalVoice.normalizeOnnxVoiceAsset(stored.onnxVoiceAsset)
        : (LocalVoice.ONNX_FIXED_VOICE_ASSET || 'voices/af.bin');
}

/**
 * Persist settings. Does not call permissions.request() — Firefox requires that
 * to start synchronously in a user-gesture handler. Pass permissionRequestPromise
 * from Save click when a host-permission request was started there.
 *
 * Autosaves leave the API URL alone: the field may hold a half-typed address.
 * Only Save passes commitApiUrl.
 *
 * @param {boolean} [isDebounced]
 * @param {{ permissionRequestPromise?: Promise<boolean>|null, commitApiUrl?: boolean }} [options]
 */
const saveOptions = async (isDebounced = false, options = {}) => {
    if (isDebounced) {
        clearTimeout(saveTimeout);
        saveTimeout = setTimeout(() => saveOptions(false), 500);
        return { ok: true, deferred: true };
    }

    const permissionRequestPromise = options.permissionRequestPromise || null;
    const form = readPopupFormSettings();
    const ttsBackend = form.ttsBackend;
    const selectionVersion = backendSelectionVersion;
    const formRevision = voiceFormRevision;
    if (!ttsBackend) {
        // An unknown persisted backend leaves no checked radio. Do not silently
        // reset the backend or reject an autosave without an explanation.
        announceStatusToast('Error: Choose a valid TTS backend before saving.', {
            color: 'var(--status-error)',
        });
        return { ok: false, error: true };
    }
    const {
        defaultSpeed, defaultVolume, autoScroll, highlightOnPage, highlightWords,
        autoplayReader, continuousReader, structurePauses, showFloatingButton,
        normalizationOptions, skipRules, theme,
    } = form;
    const settings = {
        mode: form.mode, ttsBackend, defaultSpeed, defaultVolume, autoScroll, highlightOnPage, highlightWords,
        autoplayReader, continuousReader, structurePauses, showFloatingButton,
        normalizationOptions, skipRules, theme,
    };
    if (options.commitApiUrl) {
        const rejection = commitServerSettings(settings);
        if (rejection) return rejection;
    }
    attachVoicePreference(settings, ttsBackend);

    try {
        let localValidationError = null;
        if (ttsBackend === 'mediapipe' || ttsBackend === 'onnx') {
            try {
                await validateSelectedLocalBackend(ttsBackend);
            } catch (error) {
                // An untested radio must never activate MediaPipe, but invalidated
                // validation must not prevent saving unrelated options either.
                delete settings.ttsBackend;
                // Never persist an uninstalled optional ONNX voice selection.
                if (Object.hasOwn(settings, 'onnxVoiceAsset')) {
                    delete settings.onnxVoiceAsset;
                    await showStoredOnnxVoice(formRevision);
                }
                localValidationError = error;
            }
        }
        // A preset was applied during validation: save its values, not older ones.
        if (formRevision !== voiceFormRevision) return saveOptions(false, options);
        // 1. Persist settings while retaining the previously saved backend when
        // the local model is unavailable (no silent FastAPI fallback).
        const site = editedSite;
        await persistPopupSettings(settings, ttsBackend, selectionVersion);
        await mirrorSettingsLocally({
            defaultSpeed, defaultVolume, autoScroll, highlightOnPage, highlightWords, autoplayReader,
            continuousReader, structurePauses, showFloatingButton, normalizationOptions, skipRules, theme,
        }, site);

        // 2. Host permission for non-local URL (never call request() here after awaits)
        const hasPerm = !options.commitApiUrl || await resolveHostPermissionGranted(
            settings.apiUrl, ttsBackend, permissionRequestPromise);
        if (!hasPerm) {
            showPermissionDeniedToast();
            return { ok: false, permissionDenied: true };
        }

        showSaveStatusToast(localValidationError, ttsBackend);
        return { ok: true, permissionDenied: false, backendUnavailable: !!localValidationError };
    } catch (e) {
        console.error("Error saving options", e);
        announceStatusToast('Error: ' + e.message, {
            color: 'var(--status-error)',
        });
        return { ok: false, error: true };
    }
};

const POPUP_SYNC_DEFAULTS = {
    apiUrl: 'http://127.0.0.1:8880/v1/',
    // Optional Bearer key for the FastAPI server. Empty means no auth header.
    apiKey: '',
    ttsBackend: 'fastapi',
    voice: 'af_sarah(0.5)+af_nicole(0.3)+af_sky(0.2)',
    // storage.get() leaves out keys without a default. Empty means unset, so that
    // the legacy localVoice can still migrate.
    mediaPipeVoice: '',
    onnxVoiceAsset: 'voices/af.bin',
    localVoice: 'af_heart',
    mode: 'stream',
    defaultSpeed: '1.0',
    defaultVolume: '1.0',
    autoScroll: false,
    highlightOnPage: false,
    highlightWords: false,
    autoplayReader: false,
    continuousReader: false,
    structurePauses: 'off',
    showFloatingButton: true,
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
    skipRules: {},
    customPronunciations: { version: 1, rules: [] },
    voicePresets: [],
    theme: 'light'
};

function applyThemeFromSettings(theme) {
    if (theme === 'dark') {
        document.documentElement.classList.add('dark-theme');
        localStorage.setItem('kokoro-theme', 'dark');
        syncThemeToggleLabel();
        return;
    }
    document.documentElement.classList.remove('dark-theme');
    localStorage.setItem('kokoro-theme', 'light');
    syncThemeToggleLabel();
}

function applyBackendExplanation(ttsBackend) {
    const backendExplanation = document.getElementById('backendExplanation');
    if (!backendExplanation) return;
    backendExplanation.textContent = BackendDisclosure.backendDisclosure(ttsBackend || 'fastapi');
}

/** Keep the advanced custom MediaPipe field in sync with the curated select. */
function syncMediaPipeCustomField(voiceId) {
    const customInput = document.getElementById('mediaPipeVoiceCustom');
    const advanced = document.querySelector('.media-pipe-voice-advanced');
    if (!customInput) return;
    const known = LocalVoice.isKnownMediaPipeVoice
        ? LocalVoice.isKnownMediaPipeVoice(voiceId)
        : true;
    customInput.value = known ? '' : voiceId;
    if (advanced && !known) advanced.open = true;
}

/**
 * Push a voice ID into the curated select without touching the advanced draft.
 * Used while typing so quiet autosave can persist without wiping mid-edit text.
 */
function previewMediaPipeVoiceSelection(voiceId) {
    const selectEl = document.getElementById('mediaPipeVoice');
    if (!selectEl) return LocalVoice.DEFAULT_MEDIAPIPE_VOICE || 'af_heart';
    const normalized = LocalVoice.normalizeLocalVoiceId(voiceId);
    if (LocalVoice.populateMediaPipeVoiceSelect) {
        LocalVoice.populateMediaPipeVoiceSelect(selectEl, normalized);
    } else {
        selectEl.value = normalized;
    }
    return normalized;
}

/** Apply a MediaPipe voice ID to the curated select (+ optional custom row). */
function applyMediaPipeVoiceSelection(voiceId) {
    const normalized = previewMediaPipeVoiceSelection(voiceId);
    mediaPipeVoiceBaseline = normalized;
    syncMediaPipeCustomField(normalized);
    return normalized;
}

function applyVoiceFieldsFromSettings(items) {
    currentVoices = parseVoiceString(items.voice);
    const mediaPipeVoice = LocalVoice.mediaPipeVoiceFromSettings
        ? LocalVoice.mediaPipeVoiceFromSettings(items)
        : LocalVoice.normalizeLocalVoiceId(items.mediaPipeVoice || items.localVoice);
    applyMediaPipeVoiceSelection(mediaPipeVoice);
    const onnxInput = document.getElementById('onnxVoiceAsset');
    if (onnxInput) {
        onnxInput.value = LocalVoice.onnxVoiceAssetFromSettings
            ? LocalVoice.onnxVoiceAssetFromSettings(items)
            : (LocalVoice.ONNX_FIXED_VOICE_ASSET || 'voices/af.bin');
    }
    syncVoiceUiForBackend(items.ttsBackend);
    renderVoiceMixer();
}

function showDefaultVolume() {
    const slider = document.getElementById('defaultVolume');
    const percent = `${Math.round(slider.value * 100)}%`;
    document.getElementById('defaultVolumeValue').textContent = percent;
    slider.setAttribute('aria-valuetext', percent);
}

function applyGeneralFormFields(items) {
    if (items.mode === 'stream') {
        document.getElementById('modeStream').checked = true;
    } else {
        document.getElementById('modeDownload').checked = true;
    }
    document.getElementById('defaultSpeed').value = items.defaultSpeed;
    document.getElementById('defaultVolume').value = items.defaultVolume;
    showDefaultVolume();
    document.getElementById('autoScroll').checked = items.autoScroll;
    document.getElementById('highlightOnPage').checked = items.highlightOnPage === true;
    document.getElementById('highlightWords').checked = items.highlightWords === true;
    document.getElementById('autoplayReader').checked = items.autoplayReader;
    document.getElementById('continuousReader').checked = items.continuousReader === true;
    const pauses = document.getElementById('structurePauses');
    pauses.value = items.structurePauses;
    if (!pauses.value) pauses.value = 'off';
    document.getElementById('showFloatingButton').checked = items.showFloatingButton;

    for (const rule of SKIP_RULE_NAMES) {
        document.getElementById('skip_' + rule).checked = items.skipRules?.[rule] === true;
    }
    const norm = items.normalizationOptions;
    document.getElementById('norm_normalize').checked = norm.normalize;
    document.getElementById('norm_unit').checked = norm.unit_normalization;
    document.getElementById('norm_url').checked = norm.url_normalization;
    document.getElementById('norm_email').checked = norm.email_normalization;
    document.getElementById('norm_plural').checked = norm.optional_pluralization_normalization;
    document.getElementById('norm_phone').checked = norm.phone_normalization;
    document.getElementById('norm_symbol').checked = norm.replace_remaining_symbols;
    // Settings saved before these options existed have the defaults of the server (#410).
    document.getElementById('norm_emoji').checked = norm.remove_emoji === true;
    document.getElementById('norm_caps').checked = norm.caps_normalization !== false;
}

function popupDefaults() {
    return {
        ...POPUP_SYNC_DEFAULTS,
        onnxVoiceAsset: LocalVoice.ONNX_FIXED_VOICE_ASSET || POPUP_SYNC_DEFAULTS.onnxVoiceAsset,
        localVoice: LocalVoice.DEFAULT_MEDIAPIPE_VOICE || LocalVoice.DEFAULT_LOCAL_VOICE ||
            POPUP_SYNC_DEFAULTS.localVoice,
    };
}

const restoreOptions = async () => {
    try {
        const items = await browser.storage.sync.get(popupDefaults());

        applyThemeFromSettings(items.theme);
        document.getElementById('apiUrl').value = items.apiUrl;
        const apiKeyInput = document.getElementById('apiKey');
        if (apiKeyInput) apiKeyInput.value = items.apiKey || '';
        for (const radio of document.querySelectorAll('input[name="ttsBackend"]')) {
            radio.checked = radio.value === items.ttsBackend;
        }
        applyBackendExplanation(items.ttsBackend);
        applyVoiceFieldsFromSettings(items);

        // Probe connection + voices on open (no aggressive polling).
        // Settings above are already rendered from storage — backend loss cannot blank the UI.
        if (items.ttsBackend === 'fastapi') {
            void refreshBackendStatus(items.apiUrl).catch(error => {
                console.warn('Kokoro: server availability probe failed', error);
            });
        } else if (LocalVoice.isLocalBackend(items.ttsBackend)) {
            // Soft empty state if models were removed after activation (#194 item 3).
            void refreshLocalSetupHealth(items.ttsBackend);
        }

        applyGeneralFormFields(items);
        applyPronunciationFromSettings(items.customPronunciations);
        refreshPronunciationBackendNote(items.ttsBackend);
        voicePresets = VoicePresets.normalizeStored(items.voicePresets);
        renderVoicePresets();
    } catch (e) {
        console.error("Error restoring options", e);
    }
};

function refreshPronunciationBackendNote(backend) {
    const note = document.getElementById('pronunciationBackendNote');
    if (!note) return;
    note.textContent = PronunciationDict.backendSupportNote(backend || selectedBackendValue() || 'fastapi');
}

function applyPronunciationFromSettings(stored) {
    pronunciationRules = PronunciationDict.normalizeStored(stored).rules;
    renderPronunciationRules();
    updatePronunciationPreview();
}

function setPronunciationEditorStatus(message, isError) {
    const el = document.getElementById('pronunciationEditorStatus');
    if (!el) return;
    el.textContent = message || '';
    el.style.color = isError ? 'var(--status-error)' : 'var(--note-color)';
}

function clearPronunciationEditor() {
    const idEl = document.getElementById('pronunciationEditId');
    const matchEl = document.getElementById('pronunciationMatch');
    const replacementEl = document.getElementById('pronunciationReplacement');
    const enabledEl = document.getElementById('pronunciationEnabled');
    const caseEl = document.getElementById('pronunciationCaseSensitive');
    const boundaryEl = document.getElementById('pronunciationWordBoundary');
    if (idEl) idEl.value = '';
    if (matchEl) matchEl.value = '';
    if (replacementEl) replacementEl.value = '';
    if (enabledEl) enabledEl.checked = true;
    if (caseEl) caseEl.checked = false;
    if (boundaryEl) boundaryEl.checked = true;
    setPronunciationEditorStatus('');
}

function fillPronunciationEditor(rule) {
    if (!rule) return;
    document.getElementById('pronunciationEditId').value = rule.id || '';
    document.getElementById('pronunciationMatch').value = rule.match || '';
    document.getElementById('pronunciationReplacement').value = rule.replacement || '';
    document.getElementById('pronunciationEnabled').checked = rule.enabled !== false;
    document.getElementById('pronunciationCaseSensitive').checked = !!rule.caseSensitive;
    document.getElementById('pronunciationWordBoundary').checked = rule.wordBoundary !== false;
    setPronunciationEditorStatus('Editing existing rule.');
}

function renderPronunciationRules() {
    const list = document.getElementById('pronunciationRuleList');
    const empty = document.getElementById('pronunciationEmpty');
    const searchEl = document.getElementById('pronunciationSearch');
    if (!list) return;
    const query = searchEl ? searchEl.value : '';
    const visible = PronunciationDict.filterRules(pronunciationRules, query);
    list.textContent = '';
    if (empty) {
        if (pronunciationRules.length === 0) {
            empty.hidden = false;
            empty.textContent = 'No rules yet. Add one below.';
        } else if (visible.length === 0) {
            empty.hidden = false;
            empty.textContent = 'No rules match this search.';
        } else {
            empty.hidden = true;
        }
    }

    for (const rule of visible) {
        const row = document.createElement('div');
        row.className = 'pronunciation-rule-row' + (rule.enabled ? '' : ' is-disabled');
        row.setAttribute('role', 'listitem');

        const main = document.createElement('div');
        main.className = 'pronunciation-rule-main';
        const match = document.createElement('div');
        match.className = 'pronunciation-rule-match';
        match.textContent = rule.match;
        const replacement = document.createElement('div');
        replacement.className = 'pronunciation-rule-replacement';
        replacement.textContent = '→ ' + rule.replacement;
        const meta = document.createElement('div');
        meta.className = 'pronunciation-rule-meta';
        const flags = [];
        flags.push(rule.enabled ? 'enabled' : 'disabled');
        if (rule.caseSensitive) flags.push('case-sensitive');
        if (rule.wordBoundary !== false) flags.push('word-boundary');
        meta.textContent = flags.join(' · ');
        main.appendChild(match);
        main.appendChild(replacement);
        main.appendChild(meta);

        const actions = document.createElement('div');
        actions.className = 'pronunciation-rule-actions';
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'secondary-btn';
        editBtn.textContent = 'Edit';
        editBtn.addEventListener('click', () => fillPronunciationEditor(rule));
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'secondary-btn';
        toggleBtn.textContent = rule.enabled ? 'Disable' : 'Enable';
        toggleBtn.addEventListener('click', () => {
            void togglePronunciationRule(rule.id);
        });
        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'secondary-btn';
        deleteBtn.textContent = 'Delete';
        deleteBtn.addEventListener('click', () => {
            void deletePronunciationRule(rule.id);
        });
        actions.appendChild(editBtn);
        actions.appendChild(toggleBtn);
        actions.appendChild(deleteBtn);

        row.appendChild(main);
        row.appendChild(actions);
        list.appendChild(row);
    }
}

function updatePronunciationPreview() {
    const input = document.getElementById('pronunciationPreviewInput');
    const output = document.getElementById('pronunciationPreviewOutput');
    if (!output) return;
    const sample = input && input.value ? input.value : '';
    const enabled = pronunciationRules.filter((r) => r.enabled);
    if (!sample) {
        output.textContent = enabled.length
            ? '(Enter sample text to preview replacements.)'
            : '(No enabled rules.)';
        return;
    }
    output.textContent = PronunciationDict.buildTestSample(sample, pronunciationRules);
}

let pronunciationWriteTail = Promise.resolve();

/**
 * Apply one change to the dictionary. Changes run in order, and the active
 * rules only move forward once storage has accepted them.
 * @param {(rules: object[]) => { ok: boolean, rules?: object[], error?: string }} change
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
function commitPronunciationRules(change) {
    const operation = pronunciationWriteTail.then(async () => {
        const result = change(pronunciationRules);
        if (!result.ok) return { ok: false, error: result.error };
        const payload = PronunciationDict.serializeForStorage(result.rules);
        if (!PronunciationDict.fitsSyncStorage(payload)) {
            return {
                ok: false,
                error: PronunciationDict.TOO_LARGE_MESSAGE,
            };
        }
        try {
            await browser.storage.sync.set({ customPronunciations: payload });
        } catch (error) {
            return {
                ok: false,
                error: 'Could not save the dictionary: ' + (error?.message || error),
            };
        }
        pronunciationRules = payload.rules;
        renderPronunciationRules();
        updatePronunciationPreview();
        return { ok: true };
    });
    pronunciationWriteTail = operation.catch(() => {});
    return operation;
}

async function savePronunciationRuleFromEditor() {
    const partial = {
        id: document.getElementById('pronunciationEditId').value || undefined,
        match: document.getElementById('pronunciationMatch').value,
        replacement: document.getElementById('pronunciationReplacement').value,
        enabled: document.getElementById('pronunciationEnabled').checked,
        caseSensitive: document.getElementById('pronunciationCaseSensitive').checked,
        wordBoundary: document.getElementById('pronunciationWordBoundary').checked,
    };
    const validated = PronunciationDict.validateRule(partial);
    if (!validated.ok) {
        setPronunciationEditorStatus(validated.error, true);
        return false;
    }
    const result = await commitPronunciationRules(
        (rules) => PronunciationDict.upsertRule(rules, validated.rule));
    if (!result.ok) {
        setPronunciationEditorStatus(result.error, true);
        return false;
    }
    clearPronunciationEditor();
    setPronunciationEditorStatus('Rule saved.');
    announceStatusToast('Pronunciation rule saved.');
    return true;
}

async function togglePronunciationRule(id) {
    const result = await commitPronunciationRules((rules) => {
        const rule = rules.find((r) => r.id === id);
        if (!rule) return { ok: true, rules };
        return PronunciationDict.upsertRule(rules, { ...rule, enabled: !rule.enabled });
    });
    if (!result.ok) setPronunciationEditorStatus(result.error, true);
}

async function deletePronunciationRule(id) {
    const result = await commitPronunciationRules(
        (rules) => ({ ok: true, rules: PronunciationDict.removeRule(rules, id) }));
    if (!result.ok) {
        setPronunciationEditorStatus(result.error, true);
        return;
    }
    const editing = document.getElementById('pronunciationEditId');
    if (editing && editing.value === id) clearPronunciationEditor();
    announceStatusToast('Pronunciation rule deleted.');
}

function downloadPronunciationExport() {
    const json = PronunciationDict.exportJson(pronunciationRules);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kokoro-pronunciation-dictionary.json';
    a.click();
    // Firefox can still be reading the blob after click() returns.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    const status = document.getElementById('pronunciationImportStatus');
    if (status) status.textContent = 'Exported pronunciation dictionary JSON.';
}

/**
 * Open the in-page player with the sample so the active backend speaks it.
 * The player applies the rules itself, exactly once, as in normal playback.
 * Reports ONNX fail-closed constraints in the status line; never switches backends.
 */
async function testPronunciationWithActiveBackend() {
    const status = document.getElementById('pronunciationTestStatus');
    const showStatus = (message) => {
        if (status) status.textContent = message;
    };
    const input = document.getElementById('pronunciationPreviewInput');
    const backend = selectedBackendValue() || 'fastapi';
    refreshPronunciationBackendNote(backend);
    const sample = (input && input.value.trim()) || 'Hegel argued that.';
    updatePronunciationPreview();
    showStatus('Opening player with the sample… ' +
        PronunciationDict.backendSupportNote(backend));

    try {
        const tabs = await browser.tabs.query({ active: true, currentWindow: true });
        const tab = tabs && tabs[0];
        if (!tab || tab.id == null) {
            showStatus('No active tab. Preview updated above; open a normal web page to hear TTS.');
            return false;
        }
        const sync = await browser.storage.sync.get({
            ...POPUP_SYNC_DEFAULTS,
            voice: POPUP_SYNC_DEFAULTS.voice,
        });
        const apiUrl = normalizeApiUrl(sync.apiUrl || POPUP_SYNC_DEFAULTS.apiUrl);
        const reading = {
            pendingText: sample,
            pendingContent: [{ type: 'text', content: sample }],
            pendingVoice: sync.voice,
            pendingApiUrl: apiUrl,
            pendingTtsBackend: backend,
            pendingMediaPipeVariant: sync.mediaPipeVariant || 'cpu',
            pendingLocalVoice: LocalVoice.mediaPipeVoiceFromSettings(sync),
            pendingOnnxVoiceAsset: LocalVoice.onnxVoiceAssetFromSettings(sync),
            pendingTitle: 'Pronunciation test',
            pendingNormalizationOptions: sync.normalizationOptions || POPUP_SYNC_DEFAULTS.normalizationOptions,
            pendingCustomPronunciations: PronunciationDict.serializeForStorage(pronunciationRules),
            pendingSiteSettings: null,
            pendingAutoplay: true,
        };
        const opened = await browser.runtime.sendMessage({
            action: 'SHOW_PLAYER_IN_TAB', tabId: tab.id, reading,
        });
        if (!opened?.success) {
            showStatus('Could not open the player on this tab (try a normal http(s) page). ' +
                'Rewritten preview is shown above. ' +
                PronunciationDict.backendSupportNote(backend));
            return false;
        }
        showStatus('Player opened with the sample. ' +
            PronunciationDict.backendSupportNote(backend));
        return true;
    } catch (error) {
        showStatus('Test failed: ' + (error && error.message ? error.message : error));
        return false;
    }
}

function bindPronunciationUi() {
    const saveBtn = document.getElementById('pronunciationSaveRule');
    const clearBtn = document.getElementById('pronunciationClearEditor');
    const searchEl = document.getElementById('pronunciationSearch');
    const previewInput = document.getElementById('pronunciationPreviewInput');
    const testBtn = document.getElementById('pronunciationTestBtn');
    const exportBtn = document.getElementById('pronunciationExportBtn');
    const importBtn = document.getElementById('pronunciationImportBtn');

    if (saveBtn) {
        saveBtn.addEventListener('click', () => { void savePronunciationRuleFromEditor(); });
    }
    if (clearBtn) clearBtn.addEventListener('click', () => clearPronunciationEditor());
    if (searchEl) {
        searchEl.addEventListener('input', () => renderPronunciationRules());
    }
    if (previewInput) {
        previewInput.addEventListener('input', () => updatePronunciationPreview());
    }
    if (testBtn) {
        testBtn.addEventListener('click', () => { void testPronunciationWithActiveBackend(); });
    }
    if (exportBtn) exportBtn.addEventListener('click', () => downloadPronunciationExport());
    if (importBtn) {
        // Not a file picker here: Firefox closes the popup when one opens.
        importBtn.addEventListener('click', () => {
            browser.tabs.create({ url: 'pronunciation-import.html' });
        });
    }
}

// Search Dropdown Logic
async function applySelectedBackendUi(radio) {
    applyBackendExplanation(radio.value);
    refreshPronunciationBackendNote(radio.value);
    if (radio.value === 'fastapi') {
        stickyLocalSetupFailure = null;
        localActiveSetupIssue = null;
        localSetupHealthVersion++;
        syncVoiceUiForBackend('fastapi');
        // Playback uses the stored URL, so check that one. The refresh drops
        // its result and offers Retry when the field holds an unsaved edit.
        const stored = await browser.storage.sync.get({
            apiUrl: POPUP_SYNC_DEFAULTS.apiUrl,
        });
        if (!radio.checked) return;
        const storedUrl = normalizeApiUrl(stored.apiUrl);
        const apiUrlInput = document.getElementById('apiUrl');
        if (normalizeApiUrl(apiUrlInput.value) === storedUrl) apiUrlInput.value = storedUrl;
        await refreshBackendStatus(storedUrl);
        return;
    }
    // Cancel any in-flight remote status/voice fetch when switching to local.
    refreshGeneration++;
    if (activeRefreshAbort) activeRefreshAbort.abort();
    stickyLocalSetupFailure = null;
    localActiveSetupIssue = null;
    localSetupHealthVersion++;
    syncVoiceUiForBackend(radio.value);
    const status = document.getElementById('apiStatusRow');
    if (status) status.style.display = 'none';
}

// --- Voice preview (#206) ---

let previewAudioManager = null;
let louderAudio = null; // the module, loaded with the first preview

/** Everything one preview needs. The form is read before the first await. */
async function prepareVoicePreview() {
    const text = document.getElementById('voicePreviewText').value.trim();
    const backend = selectedBackendValue();
    const mediaPipeVoice = document.getElementById('mediaPipeVoice').value;
    const onnxVoiceAsset = selectedOnnxVoiceAsset();
    const serverVoice = serializeVoiceString(currentVoices);
    const normalizationOptions = readNormalizationOptionsFromForm();
    const speed = Number(document.getElementById('defaultSpeed').value) || 1;
    const volume = Number(document.getElementById('defaultVolume').value);
    if (!text) throw new Error('Type a sample first.');
    if (!backend) throw new Error('Choose a TTS backend first.');

    const settings = { pendingTtsBackend: backend };
    if (LocalVoice.isLocalBackend(backend)) {
        // Fails when the model or voice is not installed. Nothing is downloaded.
        await validateSelectedLocalBackend(backend, onnxVoiceAsset);
        const { mediaPipeVariant } = await browser.storage.sync.get({ mediaPipeVariant: 'cpu' });
        settings.pendingMediaPipeVariant = mediaPipeVariant;
        settings.pendingLocalVoice = mediaPipeVoice;
        settings.pendingOnnxVoiceAsset = onnxVoiceAsset;
    } else {
        if (!serverVoice) throw new Error('Select a voice first.');
        const missing = missingServerVoices(serverVoice);
        if (missing.length > 0) throw new Error(missingServerVoicesMessage(missing));
        // Playback uses the stored URL, so the preview does too.
        const { apiUrl } = await browser.storage.sync.get({ apiUrl: POPUP_SYNC_DEFAULTS.apiUrl });
        settings.pendingApiUrl = normalizeApiUrl(apiUrl);
        settings.pendingVoice = serverVoice;
        settings.pendingNormalizationOptions = normalizationOptions;
        if (!await resolveHostPermissionGranted(settings.pendingApiUrl, backend, null)) {
            throw new Error(messageForKind('permission'));
        }
    }
    return {
        text: PronunciationDict.buildTestSample(text, pronunciationRules),
        settings, speed, volume,
    };
}

async function synthesizeVoicePreview(text, settings, signal) {
    if (!previewAudioManager) {
        const { AudioManager } = await import('./audio-manager.js');
        previewAudioManager ||= new AudioManager();
    }
    louderAudio ||= await import('./louder-audio.js');
    return previewAudioManager.exportAudioForText(text, { settings, signal });
}

function setVoicePreviewVolume(audio, volume) {
    const control = louderAudio.createVolumeControl(audio);
    control.set(volume);
    return control;
}

function showVoicePreviewState(state, message = '') {
    const button = document.getElementById('voicePreviewBtn');
    const active = state === 'loading' || state === 'playing';
    button.textContent = active ? 'Stop preview' : 'Preview voice';
    const texts = { loading: 'Generating the sample…', playing: 'Playing the sample.' };
    setVoiceNote('voicePreviewStatus', message || texts[state] || '', state === 'error');
}

function setVoiceNote(id, message, isError = false) {
    const note = document.getElementById(id);
    note.textContent = message;
    note.classList.toggle('is-error', isError);
}

const voicePreview = VoicePreview.createVoicePreview({
    prepare: prepareVoicePreview,
    synthesize: synthesizeVoicePreview,
    createAudio: (url) => new Audio(url),
    setVolume: setVoicePreviewVolume,
    onState: showVoicePreviewState,
});

function stopVoicePreview() {
    voicePreview.stop();
}

function bindVoicePreviewUi() {
    document.getElementById('voicePreviewBtn').addEventListener('click', () => {
        if (voicePreview.isActive()) voicePreview.stop();
        else void voicePreview.play();
    });
    document.getElementById('voicePreviewText').addEventListener('input', stopVoicePreview);
    for (const id of ['mediaPipeVoice', 'mediaPipeVoiceCustom', 'onnxVoiceAsset']) {
        document.getElementById(id).addEventListener('input', stopVoicePreview);
    }
    for (const radio of document.querySelectorAll('input[name="ttsBackend"]')) {
        radio.addEventListener('change', stopVoicePreview);
    }
    globalThis.addEventListener('pagehide', () => voicePreview.dispose());
}

// --- Voice presets (#206) ---

/** Saved presets, persisted under voicePresets. */
let voicePresets = [];
let voicePresetWriteTail = Promise.resolve();
let presetApplyVersion = 0;

/** Voices that the server did not list. Empty while its list is unknown. */
function missingServerVoices(voice) {
    if (availableVoices.length === 0) return [];
    return parseVoiceString(voice).map(({ id }) => id)
        .filter((id) => !availableVoices.includes(id));
}

function missingServerVoicesMessage(missing) {
    return 'The Kokoro server does not offer ' + missing.join(', ') + '.';
}

/** Changes run in order on the latest stored list. */
function commitVoicePresets(change) {
    const operation = voicePresetWriteTail.then(async () => {
        try {
            const stored = await browser.storage.sync.get({ voicePresets: [] });
            const result = change(VoicePresets.normalizeStored(stored.voicePresets));
            if (!result.ok) return result;
            if (!PronunciationDict.fitsSyncStorage(result.presets, 'voicePresets')) {
                return { ok: false, error: 'There is no room for more presets. Remove one first.' };
            }
            await browser.storage.sync.set({ voicePresets: result.presets });
            voicePresets = result.presets;
            renderVoicePresets();
            return { ok: true };
        } catch (error) {
            return { ok: false, error: 'Could not save the presets: ' + (error?.message || error) };
        }
    });
    voicePresetWriteTail = operation;
    return operation;
}

function currentVoiceForBackend(backend) {
    if (backend === 'mediapipe') return document.getElementById('mediaPipeVoice').value;
    if (backend === 'onnx') return selectedOnnxVoiceAsset();
    return serializeVoiceString(currentVoices);
}

async function saveVoicePreset() {
    const nameInput = document.getElementById('voicePresetName');
    const backend = selectedBackendValue();
    const preset = {
        name: nameInput.value,
        backend,
        voice: currentVoiceForBackend(backend),
        speed: document.getElementById('defaultSpeed').value,
    };
    try {
        await validateSelectedLocalBackend(backend, preset.voice);
    } catch (error) {
        setVoiceNote('voicePresetStatus', String(error?.message || error), true);
        return false;
    }
    const result = await commitVoicePresets((presets) => VoicePresets.addPreset(presets, preset));
    if (result.ok) nameInput.value = '';
    setVoiceNote('voicePresetStatus', result.ok ? 'Preset saved.' : result.error, !result.ok);
    return result.ok;
}

async function renameVoicePreset(id, name) {
    const result = await commitVoicePresets(
        (presets) => VoicePresets.renamePreset(presets, id, name));
    setVoiceNote('voicePresetStatus', result.ok ? 'Preset renamed.' : result.error, !result.ok);
    return result.ok;
}

async function removeVoicePreset(id) {
    const result = await commitVoicePresets((presets) => VoicePresets.removePreset(presets, id));
    setVoiceNote('voicePresetStatus', result.ok ? 'Preset removed.' : result.error, !result.ok);
}

function fillFormFromPreset(preset) {
    for (const radio of document.querySelectorAll('input[name="ttsBackend"]')) {
        radio.checked = radio.value === preset.backend;
    }
    if (preset.backend === 'mediapipe') applyMediaPipeVoiceSelection(preset.voice);
    else if (preset.backend === 'onnx') document.getElementById('onnxVoiceAsset').value = preset.voice;
    else {
        currentVoices = parseVoiceString(preset.voice);
        renderVoiceMixer();
    }
    const speed = document.getElementById('defaultSpeed');
    if ([...speed.options].some((option) => option.value === preset.speed)) {
        speed.value = preset.speed;
    }
}

async function checkVoicePreset(preset) {
    await validateSelectedLocalBackend(preset.backend, preset.voice);
    if (LocalVoice.isLocalBackend(preset.backend)) return;
    const missing = missingServerVoices(preset.voice);
    if (missing.length > 0) throw new Error(missingServerVoicesMessage(missing));
}

/** Select the preset's backend, voice and speed, and store them as one write. */
async function applyVoicePreset(preset) {
    const applyVersion = ++presetApplyVersion;
    const selectionAtStart = backendSelectionVersion;
    stopVoicePreview();
    setVoiceNote('voicePresetStatus', 'Applying ' + preset.name + '…');
    try {
        await checkVoicePreset(preset);
        // Another preset or backend was chosen while this one was checked.
        if (applyVersion !== presetApplyVersion) return false;
        if (selectionAtStart !== backendSelectionVersion) {
            setVoiceNote('voicePresetStatus', '');
            return false;
        }
        const version = ++backendSelectionVersion;
        voiceFormRevision++;
        fillFormFromPreset(preset);
        const defaultSpeed = document.getElementById('defaultSpeed').value;
        const settings = { ttsBackend: preset.backend, defaultSpeed };
        attachVoicePreference(settings, preset.backend);
        const site = editedSite;
        const persisted = await persistPopupSettings(settings, preset.backend, version);
        await mirrorSettingsLocally({ defaultSpeed }, site);
        if (!persisted || version !== backendSelectionVersion) {
            if (applyVersion === presetApplyVersion) setVoiceNote('voicePresetStatus', '');
            return false;
        }
        setVoiceNote('voicePresetStatus', preset.name + ' is now in use.');
        const radio = document.querySelector('input[name="ttsBackend"]:checked');
        await applySelectedBackendUi(radio);
        // The server's voice list may only be known now.
        const missing = preset.backend === 'fastapi' ? missingServerVoices(preset.voice) : [];
        if (version === backendSelectionVersion && missing.length > 0) {
            setVoiceNote('voicePresetStatus', missingServerVoicesMessage(missing), true);
        }
        return true;
    } catch (error) {
        if (applyVersion !== presetApplyVersion) return false;
        setVoiceNote('voicePresetStatus',
            preset.name + ' could not be applied. ' + (error?.message || error), true);
        return false;
    }
}

function describeServerVoice(voice) {
    return parseVoiceString(voice).map(({ id, weight }) => (
        weight === 1 ? id : id + ' ' + Math.round(weight * 100) + '%')).join(', ');
}

function describeVoicePreset(preset) {
    const voice = preset.backend === 'fastapi' ? describeServerVoice(preset.voice) : preset.voice;
    return VoicePresets.BACKEND_LABELS[preset.backend] + ' · ' + voice + ' · ' + preset.speed + 'x';
}

function voicePresetButton(text, preset, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary-btn';
    button.textContent = text;
    button.setAttribute('aria-label', text + ' ' + preset.name);
    button.addEventListener('click', onClick);
    return button;
}

function startVoicePresetRename(preset, nameElement, renameButton) {
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = VoicePresets.MAX_NAME_LEN;
    input.value = preset.name;
    input.setAttribute('aria-label', 'New name for ' + preset.name);
    const submit = () => { void renameVoicePreset(preset.id, input.value); };
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') submit();
        if (event.key === 'Escape') {
            event.preventDefault(); // Keep the popup open.
            renderVoicePresets();
        }
    });
    nameElement.replaceChildren(input);
    renameButton.replaceWith(voicePresetButton('Save name', preset, submit));
    input.focus();
    input.select();
}

function voicePresetRow(preset) {
    const row = document.createElement('div');
    row.className = 'pronunciation-rule-row';
    row.setAttribute('role', 'listitem');
    const main = document.createElement('div');
    main.className = 'pronunciation-rule-main';
    const name = document.createElement('div');
    name.className = 'pronunciation-rule-match';
    name.textContent = preset.name;
    const details = document.createElement('div');
    details.className = 'pronunciation-rule-replacement';
    details.textContent = describeVoicePreset(preset);
    const problem = document.createElement('div');
    problem.className = 'is-error';
    main.append(name, details, problem);

    const actions = document.createElement('div');
    actions.className = 'pronunciation-rule-actions';
    const apply = voicePresetButton('Apply', preset, () => { void applyVoicePreset(preset); });
    const rename = voicePresetButton('Rename', preset,
        () => startVoicePresetRename(preset, name, rename));
    const remove = voicePresetButton('Remove', preset, () => { void removeVoicePreset(preset.id); });
    actions.append(apply, rename, remove);
    row.append(main, actions);

    if (LocalVoice.isLocalBackend(preset.backend)) {
        // Offer a local preset only while its model and voice are installed.
        apply.disabled = true;
        validateSelectedLocalBackend(preset.backend, preset.voice).then(() => {
            apply.disabled = false;
        }, (error) => {
            problem.textContent = String(error?.message || error);
        });
    }
    return row;
}

function renderVoicePresets() {
    document.getElementById('voicePresetEmpty').hidden = voicePresets.length > 0;
    document.getElementById('voicePresetList').replaceChildren(...voicePresets.map(voicePresetRow));
}

function bindVoicePresetUi() {
    document.getElementById('voicePresetSave').addEventListener('click', () => {
        void saveVoicePreset();
    });
    document.getElementById('voicePresetName').addEventListener('keydown', (event) => {
        if (event.key === 'Enter') void saveVoicePreset();
    });
}

// --- Site profiles (#205) ---

/** Origin of the page that the popup was opened on, or null. */
let currentSite = null;
let siteProfiles = {};
let siteProfileWriteTail = Promise.resolve();
let formSiteRequest = 0;

/** Stored settings as the form shows them, with those of the edited site. */
async function readFormSettings(defaults, site = editedSite) {
    const stored = await browser.storage.sync.get(defaults);
    const profile = SiteProfiles.getProfile(siteProfiles, site);
    if (!profile) return stored;
    const own = SiteProfiles.splitSettings(profile.settings || {}).profile;
    return {
        ...stored,
        ...Object.fromEntries(Object.entries(own).filter(([key]) => key in defaults)),
    };
}

/**
 * Change one profile on the latest stored list, in order. A change that
 * returns null removes the profile.
 */
function changeSiteProfile(site, change) {
    const operation = siteProfileWriteTail.then(async () => {
        const key = SiteProfiles.STORAGE_KEY;
        const stored = await browser.storage.local.get({ [key]: {} });
        const profiles = { ...stored[key] };
        const profile = change(SiteProfiles.getProfile(profiles, site));
        if (profile) profiles[site] = profile;
        else delete profiles[site];
        await browser.storage.local.set({ [key]: profiles });
        siteProfiles = profiles;
        renderSiteProfiles();
    });
    siteProfileWriteTail = operation.catch(() => {});
    return operation;
}

/** Switch the form between the general settings and those of the current site. */
async function showFormFor(site) {
    const request = ++formSiteRequest;
    const items = await readFormSettings(popupDefaults(), site);
    if (request !== formSiteRequest) return;
    // Together with the fields, so that no save mixes two sets of settings.
    editedSite = site;
    // The backend is general, and its choice may still be waiting for a check.
    applyVoiceFieldsFromSettings({ ...items, ttsBackend: selectedBackendValue() });
    applyGeneralFormFields(items);
    voiceFormRevision++;
    renderSiteProfiles();
}

/** Every voice choice is kept, whichever backend is in use later. */
function profileSettingsFromForm() {
    return {
        voice: serializeVoiceString(currentVoices),
        mediaPipeVoice: LocalVoice.normalizeLocalVoiceId(
            document.getElementById('mediaPipeVoice').value),
        onnxVoiceAsset: selectedOnnxVoiceAsset(),
        defaultSpeed: document.getElementById('defaultSpeed').value,
        defaultVolume: document.getElementById('defaultVolume').value,
        autoScroll: document.getElementById('autoScroll').checked,
        highlightOnPage: document.getElementById('highlightOnPage').checked,
        normalizationOptions: readNormalizationOptionsFromForm(),
        skipRules: readSkipRulesFromForm(),
    };
}

/** Run one action from the site section, and say how it went. */
async function runSiteProfileAction(action, doneMessage) {
    try {
        await action();
        setVoiceNote('siteProfileStatus', doneMessage);
        return true;
    } catch (error) {
        setVoiceNote('siteProfileStatus',
            'Could not save the profile: ' + (error?.message || error), true);
        renderSiteProfiles();
        return false;
    }
}

function createSiteProfile() {
    const site = currentSite;
    const settings = profileSettingsFromForm();
    return runSiteProfileAction(async () => {
        await changeSiteProfile(site, () => ({ enabled: true, settings }));
        await showFormFor(site);
    }, 'Profile saved.');
}

function setSiteProfileEnabled(enabled) {
    const site = currentSite;
    return runSiteProfileAction(async () => {
        await changeSiteProfile(site, (saved) => saved && ({ ...saved, enabled }));
        await showFormFor(enabled ? site : null);
    }, enabled ? 'Profile turned on.' : 'Profile turned off.');
}

function removeSiteProfile(site) {
    return runSiteProfileAction(async () => {
        await changeSiteProfile(site, () => null);
        if (editedSite === site) await showFormFor(null);
    }, 'Profile removed.');
}

function siteProfileNote(profile) {
    if (!currentSite) return 'Site profiles are for web pages. Open one to give it its own settings.';
    if (!profile) return currentSite + ' uses your general settings.';
    if (editedSite !== currentSite) {
        return 'The profile for ' + currentSite + ' is off. It uses your general settings.';
    }
    return 'Voice, playback, normalization, scrolling, highlighting and skip choices that you ' +
        'change now apply only to ' + currentSite + '. The backend and all other settings are general.';
}

function siteProfileRow([site, profile]) {
    const row = document.createElement('div');
    row.className = 'pronunciation-rule-row';
    row.setAttribute('role', 'listitem');
    const main = document.createElement('div');
    main.className = 'pronunciation-rule-main';
    const name = document.createElement('div');
    name.className = 'pronunciation-rule-match';
    name.textContent = site;
    const details = document.createElement('div');
    details.className = 'pronunciation-rule-replacement';
    const voice = describeServerVoice(profile.settings?.voice || '');
    details.textContent = [
        profile.enabled ? 'On' : 'Off', voice, profile.settings?.defaultSpeed + 'x',
    ].filter(Boolean).join(' · ');
    main.append(name, details);
    const actions = document.createElement('div');
    actions.className = 'pronunciation-rule-actions';
    actions.append(voicePresetButton('Remove', { name: 'the profile for ' + site },
        () => { void removeSiteProfile(site); }));
    row.append(main, actions);
    return row;
}

function renderSiteProfiles() {
    const profile = SiteProfiles.getProfile(siteProfiles, currentSite);
    const entries = Object.entries(siteProfiles).sort(([a], [b]) => a.localeCompare(b));
    document.getElementById('siteProfileNote').textContent = siteProfileNote(profile);
    document.getElementById('siteProfileCreate').hidden = !currentSite || Boolean(profile);
    document.getElementById('siteProfileControls').hidden = !profile;
    document.getElementById('siteProfileEnabled').checked = profile?.enabled === true;
    document.getElementById('siteProfileDetails').hidden = entries.length === 0;
    document.getElementById('siteProfileList').replaceChildren(...entries.map(siteProfileRow));
}

/** After the general settings are shown: find this page's profile, if any. */
async function loadSiteProfile() {
    try {
        const [tabs, stored] = await Promise.all([
            browser.tabs.query({ active: true, currentWindow: true }),
            browser.storage.local.get({ [SiteProfiles.STORAGE_KEY]: {} }),
        ]);
        currentSite = SiteProfiles.siteForUrl(tabs?.[0]?.url);
        siteProfiles = stored[SiteProfiles.STORAGE_KEY] || {};
        renderSiteProfiles();
        if (SiteProfiles.getProfile(siteProfiles, currentSite)?.enabled === true) {
            await showFormFor(currentSite);
        }
    } catch (error) {
        console.warn('Kokoro: site profiles are unavailable', error);
    }
}

function bindSiteProfileUi() {
    document.getElementById('siteProfileCreate').addEventListener('click', () => {
        void createSiteProfile();
    });
    const enabled = document.getElementById('siteProfileEnabled');
    enabled.addEventListener('change', () => { void setSiteProfileEnabled(enabled.checked); });
}

const searchInput = document.getElementById('voiceSearch');
const dropdown = document.getElementById('voiceDropdown');

const voiceSort = document.getElementById('voiceSort');

function voiceGrade({ grade, recordings, duration }) {
    const badge = document.createElement('span');
    badge.className = 'voice-grade';
    badge.textContent = grade;
    const details = [
        'Quality ' + grade,
        recordings && 'recordings ' + recordings,
        duration && 'trained with ' + duration,
    ].filter(Boolean).join(', ');
    badge.title = details;
    badge.setAttribute('role', 'img'); // with a role, screen readers use the label
    badge.setAttribute('aria-label', details);
    return badge;
}

function voiceOption(voice) {
    const div = document.createElement('div');
    div.className = 'voice-option';
    div.textContent = voice;
    const quality = voiceQualities.get(voice);
    if (quality) div.appendChild(voiceGrade(quality));
    div.addEventListener('click', () => {
        if (currentVoices.length === 0) {
            currentVoices.push({ id: voice, weight: 1.0 });
        } else {
            // Split the last segment
            const lastVoice = currentVoices[currentVoices.length - 1];
            const half = lastVoice.weight / 2;
            lastVoice.weight = half;
            currentVoices.push({ id: voice, weight: half });
        }
        renderVoiceMixer();
        saveOptions();
        searchInput.value = '';
        dropdown.style.display = 'none';
    });
    return div;
}

const updateVoiceDropdown = () => {
    const query = searchInput.value.toLowerCase();
    const filtered = availableVoices.filter(v => !currentVoices.some(cv => cv.id === v) &&
        (v.toLowerCase().includes(query) || LocalVoice.voiceLanguage(v).toLowerCase().includes(query)));

    dropdown.innerHTML = '';

    const fetchFailed = voiceFetchStatus.kind === 'network'
        || voiceFetchStatus.kind === 'http'
        || voiceFetchStatus.kind === 'key-rejected'
        || voiceFetchStatus.kind === 'key-missing'
        || voiceFetchStatus.kind === 'malformed';

    if (fetchFailed && (query.length > 0 || filtered.length === 0)) {
        dropdown.style.display = 'block';
        const note = document.createElement('div');
        note.className = 'note';
        note.style.color = 'var(--status-error)';
        note.style.padding = '8px';
        note.textContent = voiceFetchStatus.message
            || messageForKind(voiceFetchStatus.kind, 'Voice list');
        dropdown.appendChild(note);
        return;
    }

    if (voiceFetchStatus.kind === 'empty' && filtered.length === 0 && (query.length > 0 || availableVoices.length === 0)) {
        dropdown.style.display = 'block';
        const note = document.createElement('div');
        note.className = 'note';
        note.style.padding = '8px';
        note.textContent = voiceFetchStatus.message || messageForKind('empty');
        dropdown.appendChild(note);
        return;
    }

    if (filtered.length > 0) {
        dropdown.style.display = 'block';
        LocalVoice.groupServerVoices(filtered, voiceQualities, voiceSort.value).forEach(({ label, voices }) => {
            const heading = document.createElement('div');
            heading.className = 'voice-group';
            heading.textContent = label;
            dropdown.append(heading, ...voices.map(voiceOption));
        });
    } else {
        dropdown.style.display = 'none';
    }
};

voiceSort.addEventListener('change', () => {
    void browser.storage.local.set({ voiceSort: voiceSort.value });
});
searchInput.addEventListener('input', updateVoiceDropdown);
document.getElementById('defaultVolume').addEventListener('input', showDefaultVolume);
searchInput.addEventListener('focus', updateVoiceDropdown);
searchInput.addEventListener('click', updateVoiceDropdown);

// Hide dropdown when clicking outside
document.addEventListener('click', (e) => {
    if (e.target !== searchInput && e.target !== dropdown) {
        dropdown.style.display = 'none';
    }
});

document.addEventListener('DOMContentLoaded', () => {
    void restoreOptions().then(loadSiteProfile);
    void browser.storage.local.get({ voiceSort: 'name' }).then((stored) => {
        voiceSort.value = stored?.voiceSort === 'quality' ? 'quality' : 'name';
    });

    // Display version
    try {
        const manifest = browser.runtime.getManifest();
        document.getElementById('version').textContent = `v${manifest.version}`;
        document.getElementById('aboutVersion').textContent = manifest.version;
    } catch (e) {
        console.error("Error getting manifest version:", e);
    }

    bindPronunciationUi();
    bindVoicePreviewUi();
    bindVoicePresetUi();
    bindSiteProfileUi();

    // Setup Autosave Listeners
    const inputs = document.querySelectorAll('input, select');
    inputs.forEach(input => {
        if (input.id === 'voiceSearch' || input.id === 'apiUrl' ||
            input.id === 'apiKey' ||
            input.id === 'mediaPipeVoice' || input.id === 'mediaPipeVoiceCustom' ||
            input.id === 'onnxVoiceAsset' ||
            input.name === 'ttsBackend' ||
            // The preview sample is not stored, and presets have their own Save (#206).
            (input.id && /^(voicePre(view|set)|siteProfile)/.test(input.id)) ||
            // Pronunciation editor has its own Save rule / import persistence (#200).
            (input.id && input.id.startsWith('pronunciation'))) return;

        const eventType = (input.type === 'text' || input.type === 'number') ? 'input' : 'change';
        input.addEventListener(eventType, () => {
            void saveOptions(input.type === 'text');
        });
    });

    const mediaPipeVoiceSelect = document.getElementById('mediaPipeVoice');
    if (mediaPipeVoiceSelect) {
        mediaPipeVoiceSelect.addEventListener('change', () => {
            applyMediaPipeVoiceSelection(mediaPipeVoiceSelect.value);
            void saveOptions(false);
        });
    }

    const mediaPipeVoiceCustom = document.getElementById('mediaPipeVoiceCustom');
    if (mediaPipeVoiceCustom) {
        // Preview into the select on valid drafts so quiet autosave persists the
        // preference, but do not sync/clear the draft (shorter catalog prefixes
        // like zm_yunxi must not wipe typing zm_yunxia). Incomplete/cleared
        // drafts restore the last committed baseline. Full sync on change.
        mediaPipeVoiceCustom.addEventListener('input', () => {
            const raw = (mediaPipeVoiceCustom.value || '').trim().toLowerCase();
            if (/^[a-z]{2}_[a-z]+$/.test(raw)) {
                previewMediaPipeVoiceSelection(raw);
            } else {
                previewMediaPipeVoiceSelection(mediaPipeVoiceBaseline);
            }
            void saveOptions(true);
        });
        mediaPipeVoiceCustom.addEventListener('change', () => {
            const raw = (mediaPipeVoiceCustom.value || '').trim().toLowerCase();
            const normalized = LocalVoice.normalizeLocalVoiceId(raw);
            // Incomplete drafts like "xx_" are truthy but invalid — keep baseline.
            const committed = (raw && normalized === raw) ? raw : mediaPipeVoiceBaseline;
            applyMediaPipeVoiceSelection(committed);
            void saveOptions(false);
        });
    }

    const onnxVoiceSelect = document.getElementById('onnxVoiceAsset');
    if (onnxVoiceSelect) {
        onnxVoiceSelect.addEventListener('change', () => {
            onnxVoiceSelect.value = LocalVoice.normalizeOnnxVoiceAsset
                ? LocalVoice.normalizeOnnxVoiceAsset(onnxVoiceSelect.value)
                : (LocalVoice.ONNX_FIXED_VOICE_ASSET || 'voices/af.bin');
            void saveOptions(false).then(() => {
                if (selectedBackendValue() === 'onnx') {
                    return refreshLocalSetupHealth('onnx');
                }
            });
        });
    }

    async function revertFailedLocalBackend(radio, explanation, isCurrentSelection, error) {
        if (!isCurrentSelection()) return;
        // Read the final persisted selection after earlier writes.
        // Never revert a newer radio choice while this await runs.
        await backendWriteTail;
        if (!isCurrentSelection()) return;
        const { ttsBackend: saved } = await browser.storage.sync.get({ ttsBackend: 'fastapi' });
        if (!isCurrentSelection()) return;
        for (const item of document.querySelectorAll('input[name="ttsBackend"]')) {
            item.checked = item.value === saved;
        }
        const label = radio.value === 'onnx' ? 'ONNX' : 'MediaPipe';
        const detail = String(error.message || error);
        explanation.textContent = label + ' unavailable: ' + detail +
            ' Use the TTS test page to install and validate it.';
        stickyLocalSetupFailure = label + ' is not ready: ' + detail +
            ' Download and test it on Test TTS backends, then select it again.';
        syncVoiceUiForBackend(saved || 'fastapi');
        refreshPronunciationBackendNote(saved || 'fastapi');
    }

    async function onTtsBackendRadioChange(radio) {
        if (!radio.checked) return;
        const version = ++backendSelectionVersion;
        const isCurrentSelection = () => version === backendSelectionVersion &&
            radio.checked && selectedBackendValue() === radio.value;
        const explanation = document.getElementById('backendExplanation');
        if (radio.value === 'mediapipe' || radio.value === 'onnx') {
            try {
                await validateSelectedLocalBackend(radio.value);
            } catch (error) {
                await revertFailedLocalBackend(radio, explanation, isCurrentSelection, error);
                return;
            }
        }
        // Validation may have completed after the user chose another backend.
        if (!isCurrentSelection()) return;
        // Serialize the writes so a delayed earlier request cannot overwrite
        // the newest radio selection, including when an autosave was pending.
        const persisted = await persistPopupSettings(
            { ttsBackend: radio.value }, radio.value, version);
        if (!persisted || !isCurrentSelection()) return;
        await applySelectedBackendUi(radio);
    }

    for (const radio of document.querySelectorAll('input[name="ttsBackend"]')) {
        radio.addEventListener('change', () => {
            void onTtsBackendRadioChange(radio);
        });
    }

    // Manual API URL Save — start host-permission request synchronously (Firefox
    // user-gesture), then persist + re-probe. Skip probe if permission denied.
    const saveApiBtn = document.getElementById('saveApiUrl');
    saveApiBtn.addEventListener('click', async () => {
        const url = normalizeApiUrl(document.getElementById('apiUrl').value);
        document.getElementById('apiUrl').value = url;
        // Must call permissions.request before any await (Firefox user-action).
        const backend = document.querySelector('input[name="ttsBackend"]:checked')?.value;
        // A pair that Save refuses needs no permission.
        const refused = apiKeyUrlProblem(url, document.getElementById('apiKey').value);
        const permissionRequestPromise = backend === 'fastapi' && !refused
            ? beginHostPermissionRequest(url) : null;
        const saveResult = await saveOptions(false, {
            permissionRequestPromise, commitApiUrl: true,
        });
        if (!saveResult?.ok || backend !== 'fastapi') {
            // Never probe a server when the selected backend is local or invalid.
            return;
        }
        await refreshBackendStatus(url, {
            hideOkAfterMs: 3000,
            permissionRequestPromise,
        });
    });

    const retryApiBtn = document.getElementById('retryApi');
    if (retryApiBtn) {
        retryApiBtn.addEventListener('click', async () => {
            // Reads and normalizes the pair; a plain-HTTP rejection is announced
            // here, and nothing is stored or probed for it.
            const pair = {};
            if (commitServerSettings(pair)) return;
            const { apiUrl: url, apiKey } = pair;
            // User gesture: start request synchronously before any await.
            const permissionRequestPromise = beginHostPermissionRequest(url);
            // Playback must use the server and key that this status describes, so
            // without a save there is nothing to report about.
            try {
                await persistPopupSettings({ apiUrl: url, apiKey });
            } catch (error) {
                console.error('Error saving API URL', error);
                announceStatusToast('Error: ' + (error?.message || error), {
                    color: 'var(--status-error)',
                });
                return;
            }
            await refreshBackendStatus(url, {
                hideOkAfterMs: 3000,
                permissionRequestPromise,
                apiKey,
            });
        });
    }

    function openTestTtsPage() {
        browser.tabs.create({ url: 'benchmark.html' });
    }
    const openBenchmarkBtn = document.getElementById('openBenchmarkBtn');
    if (openBenchmarkBtn) {
        openBenchmarkBtn.textContent = BackendDisclosure.CTA_LABEL || 'Test TTS backends';
        openBenchmarkBtn.addEventListener('click', openTestTtsPage);
    }
    const localSetupOpenTest = document.getElementById('localSetupOpenTest');
    if (localSetupOpenTest) {
        localSetupOpenTest.addEventListener('click', openTestTtsPage);
    }
    const openBenchmarkHint = document.getElementById('openBenchmarkHint');
    if (openBenchmarkHint && BackendDisclosure.CTA_HINT) {
        openBenchmarkHint.textContent = BackendDisclosure.CTA_HINT;
    }

    // Open Document Handler
    const openDocBtn = document.getElementById('openDocumentBtn');
    if (openDocBtn) {
        openDocBtn.addEventListener('click', () => {
            browser.tabs.create({ url: 'reader.html' });
        });
    }

    // --- Reading list (#201) ---
    async function saveCurrentArticle(queue) {
        setVoiceNote('readLaterStatus', 'Reading the page...');
        try {
            const result = await browser.runtime.sendMessage({ action: 'SAVE_ARTICLE', queue });
            setVoiceNote('readLaterStatus',
                result?.message || result?.error || 'The article could not be saved.', !result?.success);
        } catch (error) {
            setVoiceNote('readLaterStatus',
                'The article could not be saved: ' + (error?.message || error), true);
        }
    }
    document.getElementById('queueArticle')?.addEventListener('click', () => {
        void saveCurrentArticle(true);
    });
    document.getElementById('saveArticle')?.addEventListener('click', () => {
        void saveCurrentArticle(false);
    });
    document.getElementById('openReadingList')?.addEventListener('click', () => {
        browser.tabs.create({ url: 'reader.html#list' });
    });

    document.getElementById('pasteTextBtn')?.addEventListener('click', () => {
        browser.tabs.create({ url: 'reader.html#paste' });
    });

    void refreshShortcutsCheatSheet();
});

/** Format chrome.commands shortcut strings for the cheat sheet (Alt+Comma → Alt+,). */
function formatCommandShortcut(shortcut) {
    if (!shortcut) return 'Not set';
    // Match whole key tokens only — never substring-replace inside "Command".
    return String(shortcut).split('+').map((part) => {
        if (/^Comma$/i.test(part)) return ',';
        if (/^Period$/i.test(part)) return '.';
        if (/^ArrowLeft$/i.test(part)) return '←';
        if (/^ArrowRight$/i.test(part)) return '→';
        return part;
    }).join('+');
}

function markShortcutsCheatSheetFallback(sheet) {
    if (!sheet) return;
    sheet.setAttribute('data-shortcuts-source', 'fallback');
    const intro = document.getElementById('shortcutsIntro');
    if (intro) {
        intro.textContent = 'Could not read current bindings from the browser; ' +
            'manifest suggested defaults are shown below (Open Document Alt+M is Firefox’s ' +
            'suggestion — Chrome often has none). Confirm at chrome://extensions/shortcuts ' +
            'or Firefox Add-ons → Manage extension shortcuts.';
    }
    // Keep Open Document aligned with the Firefox suggested default + chrome note,
    // not a bare “Not set” that contradicts the install-default framing.
    const openReader = sheet.querySelector('[data-command="open-reader"] [data-shortcut]');
    if (openReader) openReader.textContent = 'Alt+M';
}

/**
 * Fill #shortcutsCheatSheet from browser.commands.getAll so reassigned keys
 * are shown instead of stale install defaults (#194 item 4).
 */
async function refreshShortcutsCheatSheet() {
    const sheet = document.getElementById('shortcutsCheatSheet');
    if (!sheet) return;
    if (!browser.commands || typeof browser.commands.getAll !== 'function') {
        markShortcutsCheatSheetFallback(sheet);
        return;
    }
    let commands;
    try {
        commands = await browser.commands.getAll();
    } catch (error) {
        console.warn('Kokoro: could not read command shortcuts', error);
        markShortcutsCheatSheetFallback(sheet);
        return;
    }
    sheet.setAttribute('data-shortcuts-source', 'live');
    const byName = new Map((commands || []).map((cmd) => [cmd.name, cmd]));
    for (const item of sheet.querySelectorAll('[data-command]')) {
        const cmd = byName.get(item.getAttribute('data-command'));
        const kbd = item.querySelector('[data-shortcut]');
        if (!kbd) continue;
        kbd.textContent = formatCommandShortcut(cmd && cmd.shortcut);
    }
}

async function checkApiConnection(url) {
    await refreshBackendStatus(url, { hideOkAfterMs: 3000 });
}

// Theme Toggle
const themeToggleBtn = document.getElementById('theme-toggle');
if (themeToggleBtn) {
    syncThemeToggleLabel();
    themeToggleBtn.addEventListener('click', () => {
        document.documentElement.classList.toggle('dark-theme');
        // Save theme immediately
        const isDark = document.documentElement.classList.contains('dark-theme');
        const theme = isDark ? 'dark' : 'light';
        localStorage.setItem('kokoro-theme', theme);
        syncThemeToggleLabel();
        browser.storage.sync.set({ theme });
        browser.storage.local.set({ theme });
    });
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        refreshBackendStatus,
        saveOptions,
        setApiStatusUI,
        normalizeApiUrl,
        apiKeyUrlProblem,
        beginHostPermissionRequest,
        syncVoiceUiForBackend,
        syncServerOnlyChrome,
        refreshLocalSetupHealth,
        refreshShortcutsCheatSheet,
        formatCommandShortcut,
        activatePopupTab,
        syncThemeToggleLabel,
        showSaveStatusToast,
        announceStatusToast,
        applyPronunciationFromSettings,
        renderPronunciationRules,
        updatePronunciationPreview,
        savePronunciationRuleFromEditor,
        testPronunciationWithActiveBackend,
        refreshPronunciationBackendNote,
        getPronunciationRulesForTests: () => pronunciationRules.slice(),
        setPronunciationRulesForTests: (rules) => {
            pronunciationRules = Array.isArray(rules) ? rules.slice() : [];
        },
        applyVoicePreset,
        createSiteProfile,
        setSiteProfileEnabled,
        removeSiteProfile,
        saveVoicePreset,
        renameVoicePreset,
        removeVoicePreset,
        getVoicePresets: () => voicePresets,
        getStickyLocalSetupFailure: () => stickyLocalSetupFailure,
        setStickyLocalSetupFailureForTests: (value) => { stickyLocalSetupFailure = value; },
        getLocalActiveSetupIssue: () => localActiveSetupIssue,
        setLocalActiveSetupIssueForTests: (value) => { localActiveSetupIssue = value; },
        getConnectionStatus: () => connectionStatus,
        getAvailableVoices: () => availableVoices,
        getVoiceFetchStatus: () => voiceFetchStatus,
    };
}

