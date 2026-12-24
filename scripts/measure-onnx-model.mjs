/**
 * Speaks 20 sentences with an ONNX model of the packaged extension in Chromium
 * (dist/chrome) or Firefox (dist/firefox), and measures speed, WASM memory and how many words a speech recognizer gets
 * wrong. Opt-in: it downloads the model (about 100 MB). Fails if the model may not be
 * offered. See docs/onnx-model-measurements.md.
 *
 *   PYTHON=.../bin/python node scripts/measure-onnx-model.mjs \
 *       [chromium|firefox] [variant] [voice asset] [folder for the audio]
 *
 * extension-page-browsers.mjs says what each browser needs, except for the sound device.
 * PYTHON needs faster-whisper. Without PYTHON the words are reported as not measured.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startChromium, startFirefox } from './extension-page-browsers.mjs';
import { problemsOf, summarize } from './onnx-measurements.mjs';

// Lists 1 and 2 of the Harvard sentences (IEEE, 1969), made for judging speech.
const SENTENCES = `The birch canoe slid on the smooth planks.
Glue the sheet to the dark blue background.
It's easy to tell the depth of a well.
These days a chicken leg is a rare dish.
Rice is often served in round bowls.
The juice of lemons makes fine punch.
The box was thrown beside the parked truck.
The hogs were fed chopped corn and garbage.
Four hours of steady work faced us.
A large size in stockings is hard to sell.
The boy was there when the sun rose.
A rod is used to catch pink salmon.
The source of the huge river is the clear spring.
Kick the ball straight and follow through.
Help the woman get back to her feet.
A pot of tea helps to pass the evening.
Smoky fires lack flame and heat.
The soft cushion broke the man's fall.
The salt breeze came across from the sea.
The girl at the booth sold fifty bonds.`.split('\n');

const [browserName = 'chromium', variant = 'q8', voice = 'voices/af.bin', audioFolder] =
    process.argv.slice(2);

// The functions below run in a page of the extension. They share `window.measurement`.

/** Downloads what is missing, and starts the model. */
async function prepare({ variant, voice }) {
    const memories = new Set();
    for (const name of ['instantiate', 'instantiateStreaming']) {
        const original = WebAssembly[name];
        WebAssembly[name] = async (source, imports = {}) => {
            const result = await original.call(WebAssembly, source, imports);
            const { exports } = result.instance || result;
            [exports, ...Object.values(imports)].flatMap(Object.values)
                .filter((value) => value instanceof WebAssembly.Memory)
                .forEach((memory) => memories.add(memory));
            return result;
        };
    }
    const catalog = await import('./model-catalog.js');
    const { ModelDataStore } = await import('./model-data-store.js');
    const { OnnxKokoroProvider } = await import('./onnx-provider.js');
    const { encodePcm16Wav } = await import('./pcm-wav.js');
    const store = new ModelDataStore({
        origin: `${location.origin}/`, cacheStorage: window.caches,
        fetchImpl: window.fetch.bind(window), responseClass: window.Response,
        streamClass: window.TransformStream,
    });
    const manifests = [catalog.dictionaryManifest(), catalog.manifestForVariant('onnx', variant)];
    if (catalog.listOnnxVoiceAssets().find((item) => item.path === voice)?.voiceVariant) {
        manifests.push(catalog.manifestForOnnxVoiceAsset(voice));
    }
    for (const manifest of manifests) await store.install(manifest);
    const provider = new OnnxKokoroProvider({
        inWorker: false, // the memory of a worker cannot be read from here
        browserApi: window.browser || window.chrome, variant, voiceAssetPath: voice,
    });
    window.measurement = { memories, provider, encodePcm16Wav };
    const start = performance.now();
    await provider.initialize();
    return { initializeMs: performance.now() - start, userAgent: navigator.userAgent,
        processors: navigator.hardwareConcurrency };
}

async function speak(text) {
    const { provider, encodePcm16Wav } = window.measurement;
    const start = performance.now();
    try {
        const { samples, sampleRateHz } = await provider.synthesize(text);
        const synthesisMs = performance.now() - start;
        const bytes = encodePcm16Wav(samples, sampleRateHz);
        const wav = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
        return { text, synthesisMs, audioSeconds: samples.length / sampleRateHz, wav };
    } catch (error) {
        return { text, error: String(error?.message || error) };
    }
}

function readMemory() {
    const sizes = [...window.measurement.memories].map((memory) => memory.buffer.byteLength);
    return Math.max(0, ...sizes) / 2 ** 20;
}

async function measure() {
    const browser = await (browserName === 'firefox' ? startFirefox() : startChromium());
    try {
        const page = await browser.openPlayer({});
        const start = await page.evaluate(prepare, { variant, voice });
        const sentences = [];
        for (const text of SENTENCES) sentences.push(await page.evaluate(speak, text));
        return { ...start, sentences, wasmMemoryMB: await page.evaluate(readMemory) };
    } finally {
        await browser.close();
    }
}

/** Adds to each sentence what the recognizer hears. */
async function transcribe(sentences) {
    const script = fileURLToPath(new URL('./transcribe-wavs.py', import.meta.url));
    const { stdout } = await promisify(execFile)(process.env.PYTHON,
        [script, ...sentences.map(({ file }) => file)]);
    const heard = JSON.parse(stdout);
    sentences.forEach((entry, index) => { entry.heard = heard[index]; });
}

const { sentences, ...run } = await measure();
const temporary = await mkdtemp(path.join(tmpdir(), 'kokoro-measure-'));
try {
    const folder = audioFolder ? path.resolve(audioFolder) : temporary;
    await mkdir(folder, { recursive: true });
    const spoken = sentences.filter(({ wav }) => wav);
    for (const [index, entry] of spoken.entries()) {
        entry.file = path.join(folder, `${variant}-${index + 1}.wav`);
        await writeFile(entry.file, Buffer.from(entry.wav, 'base64'));
    }
    if (process.env.PYTHON && spoken.length) {
        // The other numbers still count without it.
        await transcribe(spoken).catch((error) => console.error('Cannot transcribe', error));
    }
} finally {
    await rm(temporary, { recursive: true, force: true });
}
for (const { text, error, heard } of sentences) {
    console.log(`${text}\n    ${error ? `FAILED: ${error}` : heard ?? '(not transcribed)'}`);
}
const summary = summarize({ ...run, sentences });
const problems = problemsOf(summary);
console.log({ browserName, variant, voice, ...run, ...summary });
console.log(problems.length ? `May not be offered: ${problems.join('; ')}` : 'Passed');
process.exitCode = problems.length ? 1 : 0;
