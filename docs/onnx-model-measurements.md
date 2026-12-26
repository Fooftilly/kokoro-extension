# ONNX model measurements

A model or voice may be offered only after it passes this measurement (#214, #217). What was not measured does not pass.

`scripts/measure-onnx-model.mjs` speaks 20 Harvard sentences with the packaged extension in Chromium or Firefox. A speech recognizer writes down what it hears.

| Measure | Limit | What it tells |
| --- | --- | --- |
| `failedSentences` | 0 | The model gave audio that can be played for every sentence |
| `wordErrorRate` | 10% | Share of the words that the recognizer hears wrong, misses or adds |
| `wasmMemoryMB` | 512 MB | Size of the WebAssembly memory after the last sentence. It never shrinks, so this is its peak |
| `realTimeFactor` | none | Computing time for one second of audio. It depends on the computer |

The limits are in `scripts/onnx-measurements.mjs`.

## Results (2026-12-24, the voices from af_heart on 2026-12-26)

Chromium 159, CPU only, 4 cores of a Linux server.

| Model | Voice | Failed sentences | Word errors | WASM memory | Computing time per second of audio | Offered |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| q8 | af (pack) | 0 of 20 | 5.7% | 242 MB | 1.6 s | yes |
| q8 | af_bella | 0 of 20 | 3.1% | 242 MB | 1.8 s | yes |
| q8 | af_heart | 0 of 20 | 1.9% | 242 MB | 1.8 s | yes |
| q8 | af_nicole | 0 of 20 | 2.5% | 242 MB | 1.5 s | yes |
| q8 | am_fenrir | 0 of 20 | 1.9% | 242 MB | 1.5 s | yes |
| q8 | am_michael | 0 of 20 | 2.5% | 242 MB | 1.5 s | yes |
| q8 | am_puck | 0 of 20 | 6.9% | 242 MB | 1.5 s | yes |
| q8 | bf_alice | 0 of 20 | 2.5% | 242 MB | 1.6 s | yes |
| q8 | bf_emma | 0 of 20 | 2.5% | 242 MB | 1.7 s | yes |
| q8 | bf_isabella | 0 of 20 | 2.5% | 242 MB | 1.7 s | yes |
| q8 | bf_lily | 0 of 20 | 3.8% | 242 MB | 1.5 s | yes |
| q8 | bm_daniel | 0 of 20 | 3.1% | 242 MB | 1.4 s | yes |
| q8 | bm_fable | 0 of 20 | 2.5% | 242 MB | 1.8 s | yes |
| q8 | bm_george | 0 of 20 | 3.1% | 242 MB | 1.8 s | yes |
| q8 | bm_lewis | 0 of 20 | 2.5% | 242 MB | 1.5 s | yes |
| q8f16 | af (pack) | **2 of 20** | 4.8% of the other 18 | 227 MB | 1.8 s | **no** |

- **q8f16** gives values that are not numbers for "Rice is often served in round bowls." and "Smoky fires lack flame and heat.", in all three runs. The extension refuses such audio, so the reading stops there. The model is 6 MB smaller than q8 and not faster, so it was taken out of the catalog. "Remove obsolete cached model revisions" on the test page deletes an installed copy.
- af_bella and q8f16 were measured at the same time, so their computing times are a little too high.
- The voices from af_heart to bm_lewis (#411, #448) were measured several at a time, so their computing times are only rough.
- The recognizer makes mistakes of its own. "Smokey" for "Smoky" and "50" for "fifty" count as errors.

## Other systems (2026-12-24)

The workflow **ONNX model on other systems** measures q8 with the voice `af (pack)` on computers of GitHub (#215). It runs by hand, and for a pull request that changes the model catalog or the measurement. Results of [this run](https://github.com/Fooftilly/kokoro-extension/actions/runs/51647494447), 20 sentences each:

| System | Browser | Failed sentences | Word errors | WASM memory | Computing time per second of audio |
| --- | --- | ---: | ---: | ---: | ---: |
| Windows Server 2025, x64 | Chromium 158 | 0 | 5.7% | 242 MB | 0.8 s |
| Windows Server 2025, x64 | Firefox 162 | 0 | 5.7% | 242 MB | 1.1 s |
| macOS 15, Apple processor | Chromium 158 | 0 | 5.7% | 242 MB | 2.4 s |
| macOS 15, Apple processor | Firefox 162 | 0 | 5.7% | 242 MB | 1.6 s |
| Ubuntu 24.04, x64 | Chromium 158 | 0 | 6.3% | 242 MB | 1.2 s |
| Ubuntu 24.04, x64 | Firefox 162 | 0 | 5.7% | 242 MB | 1.0 s |
| Ubuntu 24.04, ARM | Chromium 158 | 0 | 5.7% | 242 MB | 3.0 s |

These are virtual computers with 3 or 4 processor cores, so the speeds say little about a computer at home. A failure there is a bug: open an issue for it.

## Not measured

- **Computers and phones of people.** Windows 10 and 11, Windows on ARM, Chrome and Edge as people install them, and Android were not tried. The measurement downloads the model and speaks, but does not play the sound or use the player.

- **How natural a voice sounds (MOS).** A recognizer cannot tell. It needs people who rate the same sentences without knowing which model speaks. The extension makes no claim about it.
- **All memory of the browser process.** Only the WebAssembly memory is measured. The script runs the model in the page to read that memory; the player runs it in a worker.
- **Other precisions and WebGPU.** WebGPU also needs a computer with a graphics card.

## Measure a model

```bash
npm run package:ci
python3 -m venv /tmp/asr && /tmp/asr/bin/pip install faster-whisper
PLAYWRIGHT_MODULE_PATH=.../playwright/index.mjs PYTHON=/tmp/asr/bin/python \
    node scripts/measure-onnx-model.mjs chromium q8 voices/af.bin /tmp/audio
GECKODRIVER_PATH=.../geckodriver FIREFOX_PATH=.../firefox PYTHON=/tmp/asr/bin/python \
    node scripts/measure-onnx-model.mjs firefox q8 voices/af.bin /tmp/audio
```

It downloads the model (about 100 MB) and the recognizer (`base.en`, about 150 MB) and takes two minutes. The audio stays in the last folder, so that you can listen to it. To try a model that is not in the catalog, add it to `model-catalog.js` on a branch first.
