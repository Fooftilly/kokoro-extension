// Original MediaPipe adapter; only the official locally packaged @mediapipe/tasks-audio
// SDK executes inference. There is no network fallback or model auto-download.
import { manifestForVariant } from './model-catalog.js';
import { ModelDataStore } from './model-data-store.js';
import { validateKokoroPcm } from './pcm-wav.js';
import { blobMatchesSha256 } from './sha256-stream.js';

function extensionStore(api, cacheStorage, fetchImpl) {
    return new ModelDataStore({
        origin: api.runtime.getURL('/'), cacheStorage, fetchImpl,
        responseClass: Response, streamClass: TransformStream,
    });
}

/** The SDK's TextToSpeech, running in mediapipe-worker.js. */
class WorkerEngine {
    constructor(worker) {
        this.worker = worker;
        this.calls = new Map();
        this.lastId = 0;
        worker.addEventListener('message', ({ data: { id, result, error } }) => {
            const call = this.calls.get(id);
            this.calls.delete(id);
            if (error === undefined) call?.resolve(result);
            else call?.reject(new Error(error));
        });
        worker.addEventListener('error', (event) => {
            this.stop(new Error('MediaPipe worker failed: ' + (event.message || 'could not start')));
        });
    }

    call(method, ...args) {
        if (this.failure) return Promise.reject(this.failure);
        const id = ++this.lastId;
        return new Promise((resolve, reject) => {
            this.calls.set(id, { resolve, reject });
            this.worker.postMessage({ id, method, args });
        });
    }

    stop(reason) {
        this.failure ??= reason;
        this.worker.terminate();
        for (const { reject } of this.calls.values()) reject(this.failure);
        this.calls.clear();
    }

    synthesize(text, options) {
        return this.call('synthesize', text, options);
    }

    cancel() {
        return this.call('cancel');
    }

    async close() {
        if (this.failure) return;
        try {
            await this.call('close');
        } finally {
            this.stop(new Error('MediaPipe engine is closed'));
        }
    }
}

/**
 * The part of the SDK that the provider uses, with the engine in a worker. The
 * worker gets the model itself, because a worker can't fetch blob URLs in
 * Firefox when the player is inside a web page.
 */
function workerSDK(browserApi, model) {
    return {
        FilesetResolver: { forAudioTasks: async (wasmPath) => wasmPath },
        TextToSpeech: {
            async createFromOptions(wasmPath, options) {
                const engine = new WorkerEngine(
                    new Worker(browserApi.runtime.getURL('mediapipe-worker.js')));
                try {
                    await engine.call('create', wasmPath, options, model);
                } catch (error) {
                    engine.stop(error);
                    throw error;
                }
                return engine;
            },
        },
    };
}

export class MediaPipeKokoroProvider {
    constructor({ variant = 'cpu', browserApi = globalThis.browser,
        cacheStorage = globalThis.caches, fetchImpl = globalThis.fetch,
        loadSDK = async (model) => workerSDK(browserApi, model) } = {}) {
        this.manifest = manifestForVariant('mediapipe', variant);
        this.variant = variant;
        this.browserApi = browserApi;
        this.cacheStorage = cacheStorage;
        this.fetchImpl = fetchImpl;
        this.loadSDK = loadSDK;
        this.engine = null;
        this.modelUrl = null;
        this.loading = null;
        this.closing = null;
        // Bumped by cancel() even while initialize() is still loading the SDK
        // (engine is null). synthesize() rechecks after initialize so a cancel
        // during cold start cannot start native inference once the engine is ready.
        this.cancellationGeneration = 0;
    }

    get store() {
        return extensionStore(this.browserApi, this.cacheStorage, this.fetchImpl);
    }

    async status() {
        return this.store.status(this.manifest);
    }

    async initialize() {
        // A caller arriving during teardown must not start a new SDK load
        // until the previous engine and its Blob URL have been released.
        if (this.closing !== null) await this.closing;
        // The worker has ended, so the next call starts a new one.
        if (this.engine?.failure) await this.close();
        if (this.engine) return;
        if (this.loading !== null) return this.loading;
        this.loading = this.loadEngine();
        try {
            await this.loading;
        } finally {
            this.loading = null;
        }
    }

    async loadEngine() {
        const store = this.store;
        if (!(await store.status(this.manifest)).ready) {
            throw new Error('MediaPipe Kokoro model is not installed. Download it explicitly first.');
        }
        const asset = this.manifest.assets[0];
        const cache = await this.cacheStorage.open('kokoro-model-data-v1');
        const response = await cache.match(store.key(this.manifest, asset));
        if (!store.isCurrent(response, asset)) throw new Error('MediaPipe model cache entry is unavailable');
        // Keep the model as a Blob from Cache Storage. Converting ~295 MB into
        // a Uint8Array and then wrapping it in a new Blob duplicates large
        // buffers before the MediaPipe SDK even initializes.
        const modelBlob = await response.blob();
        if (modelBlob.size !== asset.bytes) throw new Error('MediaPipe model cache entry length mismatch');
        // Use incremental SHA-256 over the existing Blob before SDK initialization.
        // Unlike WebCrypto.digest(blob.arrayBuffer()), this does not require
        // another ~295-MB contiguous allocation just to check cached data.
        if (!await blobMatchesSha256(modelBlob, asset)) {
            throw new Error('MediaPipe cached model failed SHA-256 integrity verification. ' +
                'Use Verify cached data, then Download to repair it.');
        }

        const sdk = await this.loadSDK(modelBlob);
        if (typeof sdk.FilesetResolver?.forAudioTasks !== 'function' ||
            typeof sdk.TextToSpeech?.createFromOptions !== 'function') {
            throw new Error('Packaged MediaPipe TextToSpeech SDK API unavailable');
        }
        const files = await sdk.FilesetResolver.forAudioTasks(
            this.browserApi.runtime.getURL('runtimes/mediapipe/wasm'));
        // The upstream browser API documents modelAssetPath for .litertlm bundles.
        // Keep this URL alive until close() in case the SDK lazily accesses assets.
        const modelUrl = URL.createObjectURL(modelBlob);
        try {
            this.engine = await sdk.TextToSpeech.createFromOptions(files, {
                baseOptions: {
                    modelAssetPath: modelUrl,
                    delegate: this.variant === 'gpu' ? 'GPU' : 'CPU',
                },
                defaultVoiceId: 'af_heart', speakingRate: 1,
                // The browser's MediaPipe virtual filesystem is ephemeral.
                cacheDirectory: ':nocache',
            });
            this.modelUrl = modelUrl;
        } catch (error) {
            URL.revokeObjectURL(modelUrl);
            throw error;
        }
    }

    async synthesize(text, { voiceId = 'af_heart', speakingRate = 1 } = {}) {
        if (typeof text !== 'string' || !text.trim() || text.length > 20000 ||
            !Number.isFinite(speakingRate) || speakingRate <= 0 || speakingRate > 4 ||
            !/^[a-z]{2}_[a-z]+$/.test(voiceId)) {
            throw new TypeError('Invalid text, speaking rate, or MediaPipe voice');
        }
        const generation = this.cancellationGeneration;
        await this.initialize();
        this.assertNotCancelled(generation);
        // Diagnostic hook for cancel-join: fire only once native synth is pending.
        this.notifyInferenceStarted();
        const result = await this.engine.synthesize(text, { voiceId, speakingRate });
        // Successful SDK execution alone does not mean it produced usable audio.
        // Never validate a backend with silent, non-finite or unbounded PCM.
        validateKokoroPcm(result?.samples, result?.sampleRateHz);
        return { samples: result.samples, sampleRateHz: result.sampleRateHz, voiceId, words: result.words };
    }

    assertNotCancelled(generation) {
        if (generation !== this.cancellationGeneration) {
            throw new DOMException('MediaPipe speech cancelled', 'AbortError');
        }
    }

    /** Optional diagnostic hook (cancel-join). Must not affect synthesis. */
    notifyInferenceStarted() {
        const hook = this.onInferenceStarted;
        if (typeof hook !== 'function') return;
        try {
            hook();
        } catch (_) {
            // Diagnostic callbacks must never fail synthesis.
        }
    }

    async cancel() {
        this.cancellationGeneration++;
        if (this.engine && typeof this.engine.cancel === 'function') await this.engine.cancel();
    }

    async close() {
        if (this.closing !== null) return this.closing;
        // SDK initialization may still be constructing the native engine.
        // Join it before taking teardown ownership.
        const closing = (async () => {
            if (this.loading !== null) {
                try {
                    await this.loading;
                } catch {
                    // The original initialize() caller observes the load error.
                    // Teardown must still release partially initialized state.
                }
            }
            const engine = this.engine;
            const modelUrl = this.modelUrl;
            this.engine = null;
            this.modelUrl = null;
            try {
                if (engine && typeof engine.close === 'function') await engine.close();
            } finally {
                if (modelUrl) URL.revokeObjectURL(modelUrl);
            }
        })();
        this.closing = closing;
        try {
            await closing;
        } finally {
            if (this.closing === closing) this.closing = null;
        }
    }
}
