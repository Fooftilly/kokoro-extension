/**
 * Speaks 20 sentences with an ONNX model of the packaged extension (dist/chrome) in
 * Chromium, and measures speed, WASM memory and how many words a speech recognizer gets
 * wrong. Opt-in: it downloads the model (about 100 MB). Fails if the model may not be
 * offered. See docs/onnx-model-measurements.md.
 *
 *   PLAYWRIGHT_MODULE_PATH=.../playwright/index.mjs PYTHON=.../bin/python \
 *       node scripts/measure-onnx-model.mjs [variant] [voice asset] [folder for the audio]
 *
 * PYTHON needs faster-whisper. Without PYTHON the words are reported as not measured.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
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

const [variant = 'q8', voice = 'voices/af.bin', audioFolder] = process.argv.slice(2);
if (!process.env.PLAYWRIGHT_MODULE_PATH) throw new Error('PLAYWRIGHT_MODULE_PATH is required');

/** Runs in a page of the extension. */
async function speak({ variant, voice, sentences }) {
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
        origin: chrome.runtime.getURL('/'), cacheStorage: caches,
        fetchImpl: fetch.bind(globalThis), responseClass: Response, streamClass: TransformStream,
    });
    const manifests = [catalog.dictionaryManifest(), catalog.manifestForVariant('onnx', variant)];
    if (catalog.listOnnxVoiceAssets().find((item) => item.path === voice)?.voiceVariant) {
        manifests.push(catalog.manifestForOnnxVoiceAsset(voice));
    }
    for (const manifest of manifests) await store.install(manifest);

    const provider = new OnnxKokoroProvider({ browserApi: chrome, variant, voiceAssetPath: voice });
    const start = performance.now();
    await provider.initialize();
    const initializeMs = performance.now() - start;
    const spoken = [];
    for (const text of sentences) {
        const from = performance.now();
        try {
            const { samples, sampleRateHz } = await provider.synthesize(text);
            const synthesisMs = performance.now() - from;
            spoken.push({
                text, synthesisMs, audioSeconds: samples.length / sampleRateHz,
                wav: Array.from(encodePcm16Wav(samples, sampleRateHz)),
            });
        } catch (error) {
            spoken.push({ text, error: String(error?.message || error) });
        }
    }
    const bytes = Math.max(0, ...[...memories].map((memory) => memory.buffer.byteLength));
    return { initializeMs, wasmMemoryMB: bytes / 2 ** 20, sentences: spoken };
}

const temporary = await mkdtemp(path.join(tmpdir(), 'kokoro-measure-'));
try {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE_PATH).href);
    const extension = path.resolve('dist/chrome');
    const context = await chromium.launchPersistentContext(path.join(temporary, 'profile'), {
        channel: 'chromium',
        headless: true,
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    let measured;
    try {
        const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
        const page = await context.newPage();
        await page.goto(`chrome-extension://${new URL(worker.url()).host}/benchmark.html`);
        measured = await page.evaluate(speak, { variant, voice, sentences: SENTENCES });
    } finally {
        await context.close();
    }

    const folder = path.resolve(audioFolder || path.join(temporary, 'audio'));
    await mkdir(folder, { recursive: true });
    const files = [];
    for (const [index, entry] of measured.sentences.entries()) {
        if (!entry.wav) continue;
        entry.file = path.join(folder, `${variant}-${index + 1}.wav`);
        await writeFile(entry.file, Buffer.from(entry.wav));
        delete entry.wav;
        files.push(entry.file);
    }
    if (process.env.PYTHON && files.length) {
        const script = fileURLToPath(new URL('./transcribe-wavs.py', import.meta.url));
        try {
            const { stdout } = await promisify(execFile)(process.env.PYTHON, [script, ...files]);
            const heard = JSON.parse(stdout);
            measured.sentences.filter(({ file }) => file)
                .forEach((entry, index) => { entry.heard = heard[index]; });
        } catch (error) {
            console.error('Cannot transcribe the audio', error); // the other numbers still count
        }
    }
    for (const { text, error, heard } of measured.sentences) {
        console.log(`${text}\n    ${error ? `FAILED: ${error}` : heard ?? '(not transcribed)'}`);
    }
    const summary = summarize(measured);
    const problems = problemsOf(summary);
    console.log({ variant, voice, initializeMs: measured.initializeMs, ...summary });
    console.log(problems.length ? `May not be offered: ${problems.join('; ')}` : 'Passed');
    process.exitCode = problems.length ? 1 : 0;
} finally {
    await rm(temporary, { recursive: true, force: true });
}
