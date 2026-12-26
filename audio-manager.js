import './tts-providers.js';
import { MediaPipeKokoroProvider } from './mediapipe-provider.js';
import { OnnxKokoroProvider } from './onnx-provider.js';
import { withModelDataLock } from './model-data-lock.js';
import { pcmToWavBlob } from './pcm-wav.js';
import { canPlayWhileArriving, playWhileArriving, receiveClip, ServerClip } from './server-clip.js';

/** Storage keys that select provider / voice / endpoint for a synthesis. */
export const AUDIO_SETTINGS_KEYS = Object.freeze([
    'pendingVoice',
    'pendingApiUrl',
    'pendingNormalizationOptions',
    'pendingTtsBackend',
    'pendingMediaPipeVariant',
    'pendingLocalVoice',
    'pendingOnnxVoiceAsset',
]);

/** Stable fingerprint so cache/export can refuse cross-tab settings drift. */
export function fingerprintAudioSettings(data) {
    return AUDIO_SETTINGS_KEYS.map((key) => {
        const value = data?.[key];
        if (value == null) return '';
        if (typeof value === 'object') return JSON.stringify(value);
        return String(value);
    }).join('\0');
}

// Extension-page-wide sequence so two AudioManager instances never mint the
// same FETCH_TTS_AUDIO token (background cancel map is process-global).
let remoteRequestSeq = 0;

/** Globally unique request token for abortable FastAPI fetches. */
export function allocateRemoteRequestId() {
    remoteRequestSeq += 1;
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return 'tts-' + remoteRequestSeq + '-' + crypto.randomUUID();
    }
    // Extension pages always expose Web Crypto; avoid Math.random (Sonar S2245).
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return 'tts-' + remoteRequestSeq + '-' + hex;
}

/** What the server gets for a sentence. */
function speechPayload(text, data, responseFormat = 'mp3', wantsWords = false) {
    return {
        model: 'kokoro',
        input: text,
        voice: data.pendingVoice,
        response_format: responseFormat,
        speed: 1.0,
        normalization_options: data.pendingNormalizationOptions,
        ...(wantsWords && { stream: true, return_timestamps: true }),
    };
}

/** Japanese and Chinese have no spaces, so the words on the screen are not known (#415). */
function separatesWords(voice) {
    return !/^\s*[jz]/i.test(voice || '');
}

export class AudioManager {
    constructor({ localProviderIdleMs = 5 * 60 * 1000 } = {}) {
        if (!Number.isInteger(localProviderIdleMs) || localProviderIdleMs < 1 ||
            localProviderIdleMs > 2147483647) {
            throw new RangeError('Local provider idle timeout must be a positive timer interval');
        }
        this.audioCache = new Map(); // index -> { promise, evicted }
        this.cacheWindow = null; // bounded recent sentences after playback advances
        this.audioPins = new Set(); // independent leases retained until downloads finish
        this.sentences = [];
        this.abortController = new AbortController();
        this.requestQueue = Promise.resolve(); // For sequential processing
        // Unlike remote HTTP requests, local inference cannot safely overlap
        // with another invocation on the same WASM engine after clear().
        this.localInferenceQueue = Promise.resolve();
        this.localProvider = null;
        this.localBackend = null;
        this.localVariant = null;
        this.localVoiceAsset = null;
        this.localProviderIdleMs = localProviderIdleMs;
        this.localIdleTimer = null;
        this.localActivityRevision = 0;
        this.objectUrls = new Set();
        this.generation = 0;
        this.playbackRequest = 0;
        this.arriving = null; // the clip that plays while it still arrives (#209)
        // Provider/voice/endpoint snapshot for this loaded player document.
        // Export and playback share it so cross-tab pending* writes cannot
        // redirect synthesis until the next initialize()/clear().
        this.defaultSettings = null;
        /** Ask the server also when each word is spoken (#415). */
        this.wantsWords = false;
        this.serversWithoutWords = new Set();
    }

    /** The words of a sentence and their times, as far as they are here. */
    spokenWords(index) {
        const entry = this.audioCache.get(index);
        return { words: entry?.words || entry?.clip?.words || [], isComplete: Boolean(entry?.url) };
    }

    /** Where to ask for speech with word times, or null. */
    captionedEndpoint(data, entry) {
        // Only servers with the usual address are known.
        if (!this.wantsWords || !entry?.isPlayed || this.serversWithoutWords.has(data.pendingApiUrl) ||
            !separatesWords(data.pendingVoice) || !/\/v1\/$/.test(data.pendingApiUrl)) return null;
        return new URL('../dev/captioned_speech', data.pendingApiUrl).href;
    }

    setDefaultSettings(settings) {
        this.defaultSettings = settings && typeof settings === 'object'
            ? { ...settings }
            : null;
    }

    clear() {
        const activity = this.beginLocalActivity();
        this.generation++;
        this.defaultSettings = null;
        this.arriving?.release();
        this.arriving = null;
        for (const entry of this.audioCache.values()) {
            this.cancelRemoteRequest(entry);
            entry.evicted = true;
        }
        this.cacheWindow = null;
        // A browser download may still be reading a blob URL after its page
        // moves to a new document. Keep only leased URLs until downloads end.
        const leasedUrls = new Set([...this.audioPins].map(pin => pin.url).filter(Boolean));
        for (const url of this.objectUrls) {
            if (!leasedUrls.has(url)) URL.revokeObjectURL(url);
        }
        this.objectUrls = new Set([...this.objectUrls].filter(url => leasedUrls.has(url)));
        if (this.localProvider) {
            // Cancellation is best-effort but can still be in flight after the
            // previous synthesize() promise settles. Join both operations before
            // allowing a new session to reuse or replace the WASM provider.
            const provider = this.localProvider;
            const cancellation = Promise.resolve().then(() => provider.cancel()).catch(error => {
                console.warn('Local TTS cancellation failed', error);
            });
            this.localInferenceQueue = Promise.all([
                this.localInferenceQueue.catch(() => {}),
                cancellation,
            ]).then(() => {});
        }
        this.audioCache.clear();
        this.sentences = [];
        if (this.abortController) this.abortController.abort();
        this.abortController = new AbortController();
        this.requestQueue = Promise.resolve();
        // A cleared session can leave a warm model behind, including when
        // cancellation takes longer than the last synthesis. Start its idle
        // countdown only after that whole native-operation lane settles.
        void this.localInferenceQueue.then(() => this.scheduleLocalIdleRelease(activity));
    }

    beginLocalActivity() {
        if (this.localIdleTimer !== null) clearTimeout(this.localIdleTimer);
        this.localIdleTimer = null;
        return ++this.localActivityRevision;
    }

    scheduleLocalIdleRelease(activity) {
        if (activity !== this.localActivityRevision || !this.localProvider) return;
        const provider = this.localProvider;
        this.localIdleTimer = setTimeout(() => {
            this.localIdleTimer = null;
            // Use the same lane as inference and cancellation. A new request
            // either invalidates this pending release, or waits for the native
            // close already in progress before it constructs a fresh provider.
            const closing = this.localInferenceQueue.then(async () => {
                if (activity !== this.localActivityRevision || this.localProvider !== provider) return;
                this.localProvider = null;
                this.localBackend = null;
                this.localVariant = null;
                this.localVoiceAsset = null;
                await provider.close();
            });
            this.localInferenceQueue = closing.catch(error => {
                console.warn('Local TTS idle release failed', error);
            });
        }, this.localProviderIdleMs);
    }

    setSentences(sentences) {
        this.sentences = sentences;
    }

    // Called only after the new playback source has replaced the old one.
    // Retain two sentences behind for Prev/retry and two ahead for prefetch.
    retainWindow(center, behind = 2, ahead = 2) {
        if (!Number.isInteger(center) || center < 0 || center >= this.sentences.length ||
            !Number.isInteger(behind) || behind < 0 ||
            !Number.isInteger(ahead) || ahead < 0) {
            throw new RangeError('Invalid audio cache window');
        }
        this.cacheWindow = { first: center - behind, last: center + ahead };
        for (const [index, entry] of this.audioCache) {
            if (this.isOutsideWindow(index) && !this.isPinned(index)) {
                this.evictAudio(index, entry);
            }
        }
    }

    isOutsideWindow(index) {
        return this.cacheWindow !== null &&
            (index < this.cacheWindow.first || index > this.cacheWindow.last);
    }

    isPinned(index) {
        return [...this.audioPins].some(pin =>
            pin.index === index && pin.generation === this.generation);
    }

    /**
     * Revoke a pin-owned Blob URL only when no other pin and no live cache
     * entry still references that exact URL. Ownership is by URL identity,
     * not sentence index — settings-detach leaves the old URL on the pin
     * while the cache slot holds a newer blob.
     */
    releasePinUrl(url) {
        if (!url) return;
        if ([...this.audioPins].some(pin => pin.url === url)) return;
        for (const entry of this.audioCache.values()) {
            if (entry.url === url) return;
        }
        if (this.objectUrls.delete(url)) URL.revokeObjectURL(url);
    }

    evictAudio(index, entry) {
        if (this.audioCache.get(index) !== entry) return;
        this.audioCache.delete(index);
        this.cancelRemoteRequest(entry);
        entry.evicted = true;
        // Reclaim an already-resolved URL immediately so memory is bounded
        // after a navigation. A pending entry may still settle later; then
        // revoke only manager-owned blob URLs, never server MP3 Data URLs.
        // Skip URLs still leased by a download/export pin.
        const revoke = url => {
            if ([...this.audioPins].some(pin => pin.url === url)) return;
            if (this.objectUrls.delete(url)) URL.revokeObjectURL(url);
        };
        if (entry.url) revoke(entry.url);
        else void entry.promise.then(revoke, () => {});
    }

    // Save/download leases outlive a reading-session reset. They are independent
    // of the bounded cache, and cannot accidentally pin a reused sentence index.
    // When `settings` is provided, only bind a cache URL that matches that
    // fingerprint so an export lease cannot pin a cross-tab / wrong-voice blob.
    // Call before awaiting getAudio so prioritizeNavigation cannot drop the
    // export's in-flight synthesis.
    pinAudio(index, { settings = null } = {}) {
        const wantKey = settings ? fingerprintAudioSettings(settings) : null;
        const cached = this.audioCache.get(index);
        let url = null;
        if (cached) {
            const matched = wantKey === null || cached.settingsKey === wantKey;
            if (matched) {
                url = cached.url || null;
            } else if (!this.isPinned(index)) {
                // Drop mismatched unpinned audio so this lease does not bind
                // the wrong blob and getAudio can synthesize under `settings`.
                this.evictAudio(index, cached);
            } else {
                // Another pin still owns the mismatched URL — free the slot
                // without revoking that download's blob.
                this.audioCache.delete(index);
                cached.evicted = true;
                cached.pending = false;
            }
        }
        const pin = {
            index, generation: this.generation,
            url,
        };
        this.audioPins.add(pin);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.audioPins.delete(pin);
            if (pin.generation !== this.generation) {
                // clear() deliberately retained this URL while the download ran.
                this.releasePinUrl(pin.url);
                return;
            }
            const entry = this.audioCache.get(pin.index);
            // Same-generation, same-URL cache entry outside the window: evict.
            // Detached pins (cache replaced under a new settings fingerprint)
            // fall through to releasePinUrl so the orphaned blob is reclaimed.
            if (entry && entry.url === pin.url &&
                this.isOutsideWindow(pin.index) && !this.isPinned(pin.index)) {
                this.evictAudio(pin.index, entry);
            } else {
                this.releasePinUrl(pin.url);
            }
        };
    }

    // Drop obsolete queued syntheses before placing the actively selected
    // sentence on the serialized inference lane. If this sentence already
    // entered the model, reuse that in-flight work instead of running it twice.
    // The same goes for the next two sentences, which are prefetched right after.
    // Keep generated URLs until the player replaces the old audio source.
    prioritizeNavigation(index) {
        if (!Number.isInteger(index) || index < 0 || index >= this.sentences.length) {
            throw new RangeError('Invalid requested sentence index');
        }
        for (const [cachedIndex, entry] of this.audioCache) {
            if (entry.executing && cachedIndex > index && cachedIndex <= index + 2) continue;
            if (entry.pending && !this.isPinned(cachedIndex) &&
                (cachedIndex !== index || (entry.speculative && !entry.executing))) {
                this.evictAudio(cachedIndex, entry);
            }
        }
    }

    async getAudio(index, { speculative = false, settings = null, signal = null } = {}) {
        if (!Number.isInteger(index) || index < 0 || index >= this.sentences.length) return null;

        const effectiveSettings = settings || this.defaultSettings;
        const wantKey = effectiveSettings
            ? fingerprintAudioSettings(effectiveSettings)
            : null;
        if (this.audioCache.has(index)) {
            const cached = this.audioCache.get(index);
            // Reuse only when no snapshot was requested, or the cached entry
            // was produced under that same snapshot.
            if (wantKey === null || cached.settingsKey === wantKey) {
                return cached.promise;
            }
            if (!this.isPinned(index)) {
                this.evictAudio(index, cached);
            } else if (this.audioCache.get(index) === cached) {
                // Detach the cache slot without revoking — download pins still
                // own the previous Blob URL. Fall through to synthesize under
                // the requested settings into a new cache entry.
                this.audioCache.delete(index);
                cached.evicted = true;
                cached.pending = false;
            }
        }

        if (this.audioCache.has(index)) {
            return this.audioCache.get(index).promise;
        }

        // Only gate brand-new synthesis. Shared cache hits above keep running
        // for playback even when an export AbortSignal is already aborted.
        if (signal?.aborted) {
            throw new DOMException('Audio request cancelled', 'AbortError');
        }

        const generation = this.generation;
        const entry = {
            promise: null, evicted: false, url: null,
            pending: true, speculative, executing: false,
            settingsKey: wantKey,
            remoteRequestId: null,
            isPlayed: true,
            words: null,
            clip: canPlayWhileArriving() ? new ServerClip() : null,
        };
        // Export AbortSignal is honored by the overlay awaitAbortable race and
        // by cancelPendingSynthesis after eviction — do not fold it into the
        // shared cache promise (playback may own the same entry).
        const promise = this.fetchAudio(
            this.sentences[index].text, generation, entry, effectiveSettings);
        entry.promise = promise;
        this.audioCache.set(index, entry);
        void promise.then(url => {
            entry.pending = false;
            entry.url = url;
            // Only fill pins that are still waiting for their first URL.
            // Never retarget an in-flight download pin that already owns a blob.
            for (const pin of this.audioPins) {
                if (pin.index === index && pin.generation === generation &&
                    pin.url === null) {
                    pin.url = url;
                }
            }
        }, () => {});
        // A missing model or transient server error must not poison retries.
        // Do not remove a newer request for the same sentence.
        void promise.catch(() => {
            entry.pending = false;
            if (this.generation === generation && this.audioCache.get(index) === entry) {
                this.audioCache.delete(index);
            }
        });
        return promise;
    }

    /**
     * What to play for a sentence: its complete clip, or, as soon as the first
     * bytes of it are here, one that still arrives. That one also has `failed`
     * (see playWhileArriving) and `complete`, the URL of the complete clip.
     */
    async getPlayback(index) {
        this.arriving?.release();
        this.arriving = null;
        const request = ++this.playbackRequest;
        const audio = this.getAudio(index);
        const entry = this.audioCache.get(index);
        const startsEarly = Boolean(entry?.clip) && await Promise.race([
            audio.then(() => false), entry.clip.started.then(() => true)]);
        // Nobody plays a sentence any more once another one was asked for.
        const isLatest = request === this.playbackRequest;
        if (!startsEarly || !isLatest || entry.clip.isComplete || entry.evicted) return { url: await audio };
        audio.catch(() => {}); // the player asks for it only if `failed` resolves
        this.arriving = { ...playWhileArriving(entry.clip), complete: audio };
        return this.arriving;
    }

    /** Stop a request that the background still has open. */
    cancelRemoteRequest(entry) {
        const requestId = entry.remoteRequestId;
        if (requestId == null) return;
        entry.remoteRequestId = null;
        void browser.runtime.sendMessage({
            action: 'CANCEL_FETCH_TTS_AUDIO',
            requestId,
        })?.catch(() => {});
    }

    /**
     * Best-effort cancel of an export-owned in-flight synthesis. Does not
     * touch playback's current sentence — callers must skip that index.
     * Aborts background HTTP via requestId and local WASM via provider.cancel.
     * Local cancel is joined into `localInferenceQueue` so the next synthesize
     * / switch / close waits for cancel to finish (same contract as clear()).
     */
    cancelPendingSynthesis(entry) {
        if (!entry || entry.evicted) return;
        this.cancelRemoteRequest(entry);
        if (entry.executing && this.localProvider) {
            const provider = this.localProvider;
            const cancellation = Promise.resolve().then(() => provider.cancel())
                .catch(error => {
                    console.warn('Local TTS cancellation failed', error);
                });
            this.localInferenceQueue = Promise.all([
                this.localInferenceQueue.catch(() => {}),
                cancellation,
            ]).then(() => {});
        }
    }

    prefetch(index) {
        if (Number.isInteger(index) && index >= 0 &&
            index < this.sentences.length && !this.audioCache.has(index)) {
            void this.getAudio(index, { speculative: true }).catch(error => {
                if (error.name !== 'AbortError') console.warn('Kokoro prefetch failed:', error);
            });
        }
    }

    // One large WASM engine at a time. Switching happens inside the serialized
    // cache-read lease, so native teardown completes before another model loads.
    async switchLocalProvider(backend, variant, generation, isStale, voiceAssetPath) {
        const onnxVoice = voiceAssetPath || 'voices/af.bin';
        if (this.localProvider && this.localBackend === backend &&
            this.localVariant === variant &&
            (backend !== globalThis.KokoroTtsProviders.ONNX ||
                this.localVoiceAsset === onnxVoice)) return;
        if (this.localProvider) await this.localProvider.close();
        if (generation !== this.generation || isStale()) {
            throw new DOMException('Local generation cancelled', 'AbortError');
        }
        this.localProvider = backend === globalThis.KokoroTtsProviders.MEDIAPIPE
            ? new MediaPipeKokoroProvider({ variant })
            : new OnnxKokoroProvider({ variant, voiceAssetPath: onnxVoice });
        this.localBackend = backend;
        this.localVariant = variant;
        this.localVoiceAsset = backend === globalThis.KokoroTtsProviders.ONNX
            ? onnxVoice : null;
    }

    async localAudio(text, data, backend, isStale = () => false, onSynthesisStart = () => {}, entry = null) {
        const activity = this.beginLocalActivity();
        // Local PCM synthesis runs only in the extension-owned playback page.
        // A clear() starts a new session, but the previous WASM synthesis may
        // still be running even after cancel() returns. Serialize local jobs
        // across sessions; never concurrently invoke the same engine.
        const generation = this.generation;
        const abortSignal = this.abortController.signal;
        // q8 is the only ONNX model in the catalog.
        const variant = backend === globalThis.KokoroTtsProviders.MEDIAPIPE
            ? (data.pendingMediaPipeVariant || 'cpu') : 'q8';
        const onnxVoiceAsset = data.pendingOnnxVoiceAsset || 'voices/af.bin';
        const synthesisOptions = backend === globalThis.KokoroTtsProviders.MEDIAPIPE
            ? { voiceId: data.pendingLocalVoice || 'af_heart' }
            : { speed: 1, spellUnknownWords: true };
        const work = this.localInferenceQueue.catch(() => {}).then(async () => {
            if (generation !== this.generation || isStale()) {
                throw new DOMException('Local generation cancelled', 'AbortError');
            }
            // Shared read lease spans model initialization and synthesis, so
            // other extension tabs cannot remove or replace cached model data
            // while this provider is consuming it.
            return withModelDataLock(async () => {
                if (generation !== this.generation || isStale()) {
                    throw new DOMException('Local generation cancelled', 'AbortError');
                }
                await this.switchLocalProvider(
                    backend, variant, generation, isStale, onnxVoiceAsset);
                // MediaPipe cold start can spend a long time in initialize() with
                // engine still null. Finish that under the model-data lease, then
                // recheck staleness before marking native synthesis started —
                // cancel during pending initialize must not reach engine.synthesize.
                // ONNX keeps dictionary-first preflight (#179) and initializes
                // inside synthesize after lexicon / phoneme validation.
                if (backend === globalThis.KokoroTtsProviders.MEDIAPIPE) {
                    await this.localProvider.initialize();
                    if (generation !== this.generation || isStale()) {
                        throw new DOMException('Local generation cancelled', 'AbortError');
                    }
                }
                // Mark the request only when it actually reaches the official
                // engine, not while waiting behind prior queued work. Recheck
                // after the hook (outside its try/catch) so an aborting hook
                // cannot start cancelled inference on the shared lane.
                try {
                    onSynthesisStart();
                } catch (_) { /* diagnostic */ }
                if (generation !== this.generation || isStale()) {
                    throw new DOMException('Local generation cancelled', 'AbortError');
                }
                let result;
                try {
                    result = await this.localProvider.synthesize(text, synthesisOptions);
                } catch (error) {
                    // A best-effort cancel() may make the SDK throw its own error.
                    // The caller requested cancellation; never misreport the stale
                    // session as a fresh inference failure or synthesize a fallback.
                    if (generation !== this.generation || isStale()) {
                        throw new DOMException('Local generation cancelled', 'AbortError');
                    }
                    throw error;
                }
                if (generation !== this.generation || isStale()) {
                    throw new DOMException('Local generation cancelled', 'AbortError');
                }
                // MediaPipe always gives them, and ONNX never.
                if (entry && separatesWords(synthesisOptions.voiceId)) entry.words = result.words;
                const url = URL.createObjectURL(pcmToWavBlob(result.samples, result.sampleRateHz));
                this.objectUrls.add(url);
                return url;

            }, { mode: 'shared', signal: abortSignal });
        }).finally(() => this.scheduleLocalIdleRelease(activity));
        // A rejected or cancelled previous generation cannot poison the lane.
        this.localInferenceQueue = work.catch(() => {});
        return work;
    }

    /** All of a clip that arrived in pieces, as a URL like that of any other clip. */
    completeClip(clip, sentBytes) {
        if (!clip?.bytes || clip.bytes !== sentBytes) {
            throw new Error('The audio did not arrive completely');
        }
        clip.complete();
        const url = URL.createObjectURL(clip.toBlob());
        this.objectUrls.add(url);
        return url;
    }

    /** Speech of the server, with the times of its words if they are wanted and it has them. */
    async remoteAudio(text, data, onRequestStart = () => {}, { entry = null } = {}) {
        if (!data.pendingApiUrl) throw new Error('Missing API URL');
        const endpoint = new URL('audio/speech', data.pendingApiUrl).href;
        const captioned = this.captionedEndpoint(data, entry);
        try {
            if (!captioned) return await this.requestAudio(endpoint, text, data, onRequestStart, { entry });
            const spoken = await this.captionedAudio(captioned, text, data, onRequestStart, entry);
            const url = spoken || await this.requestAudio(endpoint, text, data, () => {}, { entry });
            // The server works, but not with word times. Don't ask it again for each sentence.
            if (!entry.words?.length && /\p{L}/u.test(text)) this.serversWithoutWords.add(data.pendingApiUrl);
            return url;
        } catch (error) {
            entry?.clip?.fail(error);
            throw error;
        }
    }

    /** Speech with the times of its words, or null if the usual request has to do. */
    async captionedAudio(endpoint, text, data, onRequestStart, entry) {
        try {
            return await this.requestAudio(endpoint, text, data, onRequestStart, { entry, wantsWords: true });
        } catch (error) {
            // Not after a part of it was played.
            if (error.name === 'AbortError' || entry.clip?.bytes) throw error;
            return null;
        }
    }

    async requestAudio(endpoint, text, data, onRequestStart, { entry = null, wantsWords = false } = {}) {
        // Tag the cache entry so export cancel can CANCEL_FETCH_TTS_AUDIO
        // without cloning AbortSignal across the MV3 messaging boundary.
        const requestId = allocateRemoteRequestId();
        if (entry) entry.remoteRequestId = requestId;
        // A server prefetch that already reached the background request is
        // useful if its sentence becomes active. Avoid issuing it twice.
        try {
            onRequestStart();
        } catch (_) { /* diagnostic */ }
        if (entry?.evicted) {
            throw new DOMException('Audio request cancelled', 'AbortError');
        }
        // The background passes the bytes on only if it finds this port.
        const clip = entry?.clip;
        const closePort = clip ? receiveClip(requestId, clip) : null;
        try {
            const result = await browser.runtime.sendMessage({
                action: 'FETCH_TTS_AUDIO',
                backend: 'fastapi',
                requestId,
                endpoint,
                ...(wantsWords && { wantsWords }),
                payload: speechPayload(text, data, entry?.responseFormat, wantsWords),
            });
            if (result?.aborted || entry?.evicted) {
                throw new DOMException('Audio request cancelled', 'AbortError');
            }
            if (!result?.success) throw new Error(result?.error || 'Background fetch failed');
            const url = result.dataUrl || this.completeClip(clip, result.sentBytes);
            if (wantsWords) entry.words = result.words || clip.words;
            return url;
        } finally {
            closePort?.();
            if (entry && entry.remoteRequestId === requestId) {
                entry.remoteRequestId = null;
            }
        }
    }

    async routeAudio(text, data, isStale = () => false, onSynthesisStart = () => {},
        { entry = null } = {}) {
        // Resolve through the same strict IDs as the background dispatcher.
        // An unknown explicit value must NEVER be interpreted as FastAPI.
        const backend = globalThis.KokoroTtsProviders.resolveBackend(data.pendingTtsBackend);
        if (backend === globalThis.KokoroTtsProviders.MEDIAPIPE ||
            backend === globalThis.KokoroTtsProviders.ONNX) {
            return this.localAudio(text, data, backend, isStale, onSynthesisStart, entry);
        }
        if (backend === globalThis.KokoroTtsProviders.FASTAPI) {
            return this.remoteAudio(text, data, onSynthesisStart, { entry });
        }
    }

    /**
     * Synthesize one export utterance without touching the playback sentence
     * list or index-keyed cache (#197 entire-document). Shares the same
     * provider / request lanes as normal playback. The Kokoro server gives the
     * `responseFormat`; the local backends always give WAV.
     */
    async exportAudioForText(text, {
        settings = null,
        signal = null,
        onSynthesisStart = null,
        responseFormat = 'mp3',
    } = {}) {
        if (typeof text !== 'string' || !text.trim()) {
            throw new TypeError('Export text required');
        }
        if (signal?.aborted) {
            throw new DOMException('Audio request cancelled', 'AbortError');
        }
        const entry = {
            promise: null, evicted: false, url: null,
            pending: true, speculative: false, executing: false,
            settingsKey: null, remoteRequestId: null, responseFormat,
        };
        const onAbort = () => {
            // Cancel before marking evicted — cancelPendingSynthesis no-ops
            // once entry.evicted is true, which would skip CANCEL_FETCH / local
            // provider.cancel and leave the shared request lane blocked.
            this.cancelPendingSynthesis(entry);
            entry.evicted = true;
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            if (typeof onSynthesisStart === 'function') {
                // Fired from routeAudio when native/remote work actually starts;
                // stash so fetchAudio's onSynthesisStart can invoke it.
                entry._exportOnStart = onSynthesisStart;
            }
            const generation = this.generation;
            // Prefer an explicit override, else the loaded session snapshot —
            // never re-read shared storage for export when a snapshot exists.
            const promise = this.fetchAudio(
                text, generation, entry, settings || this.defaultSettings);
            entry.promise = promise;
            const url = await promise;
            entry.pending = false;
            entry.url = url;
            return { url, entry, release: () => {
                entry.evicted = true;
                if (url && this.objectUrls.delete(url)) URL.revokeObjectURL(url);
            } };
        } finally {
            signal?.removeEventListener('abort', onAbort);
            entry.pending = false;
        }
    }

    async fetchAudio(text, generation = this.generation, entry = null, settingsOverride = null) {
        const isStale = () => generation !== this.generation || entry?.evicted === true;
        // Export (and any caller) may pass an immutable snapshot so cross-tab
        // writes to pendingTtsBackend / API URL / voice cannot redirect synthesis.
        const data = settingsOverride || await browser.storage.local.get([
            ...AUDIO_SETTINGS_KEYS,
        ]);
        if (entry && settingsOverride && entry.settingsKey == null) {
            entry.settingsKey = fingerprintAudioSettings(data);
        }
        if (isStale()) {
            throw new DOMException('Audio request cancelled', 'AbortError');
        }
        // Preserve serialized generation and recover the queue after earlier errors.
        // Recheck inside the queue: clear() may run while this request is waiting
        // behind another synthesis, or while remote synthesis is in progress.
        this.requestQueue = this.requestQueue.catch(() => {}).then(async () => {
            if (isStale()) {
                throw new DOMException('Audio request cancelled', 'AbortError');
            }
            try {
                const audio = await this.routeAudio(text, data, isStale, () => {
                    if (entry) entry.executing = true;
                    const hook = entry?._exportOnStart;
                    if (typeof hook === 'function') {
                        try { hook(entry); } catch (_) { /* diagnostic */ }
                    }
                }, { entry });
                if (isStale()) {
                    if (this.objectUrls.delete(audio)) URL.revokeObjectURL(audio);
                    throw new DOMException('Audio request cancelled', 'AbortError');
                }
                return audio;
            } catch (error) {
                if (error.name === 'AbortError' || error.name === 'UnreadableTextError') throw error;
                let message = error.message;
                if (message === 'Failed to fetch') {
                    message = `Connection failed. Is Kokoro-FastAPI running on ${data.pendingApiUrl || 'unknown URL'}?`;
                }
                console.error('Kokoro Fetch failed:', error);
                throw new Error(message);
            }
        });
        return this.requestQueue;
    }
}
