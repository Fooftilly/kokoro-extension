// Runs the packaged MediaPipe SDK for mediapipe-provider.js. A sentence can take
// many seconds, and in the page nothing would react in that time.
// This is a classic worker because the SDK loads its WASM script with importScripts().
let engine;

// The SDK sends usage data to Google (odml.pa.googleapis.com). This extension has
// no telemetry, so the SDK gets only the files that are packaged with it.
const fetchPackaged = self.fetch.bind(self);
const packageRoot = new URL('/', self.location.href).href;
self.fetch = async (resource, options) => {
    const { href } = new URL(resource.url ?? resource, self.location.href);
    if (!href.startsWith(packageRoot)) throw new Error('The voice engine can only load packaged files');
    return fetchPackaged(resource, options);
};

const methods = {
    async create(wasmPath, options, model) {
        const { FilesetResolver, TextToSpeech } = await import('./runtimes/mediapipe/audio_bundle.mjs');
        engine = await TextToSpeech.createFromOptions(await FilesetResolver.forAudioTasks(wasmPath), {
            ...options,
            baseOptions: {
                delegate: options.baseOptions.delegate,
                // What the SDK does with a modelAssetPath too, after fetching it.
                modelAssetBuffer: new Uint8Array(await model.arrayBuffer()),
            },
        });
    },
    async synthesize(text, options) {
        const { samples, sampleRateHz, wordTimestamps = [] } = await engine.synthesize(text, options);
        // Only the samples: a view would be sent with all of the memory behind it.
        const words = wordTimestamps.map(({ word, startSec }) => ({ word, start: startSec }));
        return { samples: samples.slice(), sampleRateHz, words };
    },
    cancel: () => engine.cancel?.(),
    close: () => engine.close(),
};

self.addEventListener('message', async ({ data: { id, method, args } }) => {
    try {
        self.postMessage({ id, result: await methods[method](...args) });
    } catch (error) {
        self.postMessage({ id, error: String(error?.message || error) });
    }
});
