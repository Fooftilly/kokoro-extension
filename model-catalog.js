// Pinned, independently verifiable Kokoro data manifests. All assets are DATA,
// not executable JS/WASM. Hashes and byte sizes are from the Hugging Face Hub
// blob metadata at the exact commit SHA below (2026-11-07).
const REPOSITORIES = Object.freeze({
    mediapipe: { name: 'litert-community/Kokoro-82M', revision: '33ad69fec6c4d9eb10a547aaf9a8c63e7c446a56' },
    onnx: { name: 'onnx-community/Kokoro-82M-v1.0-ONNX', revision: '1939ad2a8e416c0acfeecc08a694d14ef25f2231' },
});

function sha256SRI(hex) {
    if (!/^[a-f0-9]{64}$/.test(hex)) throw new TypeError('Invalid SHA-256 hex digest');
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let output = '';
    for (let i = 0; i < 64; i += 6) {
        const bytes = [];
        for (let j = 0; j < 6 && i + j < 64; j += 2) {
            bytes.push(Number.parseInt(hex.slice(i + j, i + j + 2), 16));
        }
        const [a, b, c] = bytes;
        output += alphabet[a >> 2];
        output += alphabet[((a & 3) << 4) | (b === undefined ? 0 : b >> 4)];
        output += b === undefined ? '=' : alphabet[((b & 15) << 2) | (c === undefined ? 0 : c >> 6)];
        output += c === undefined ? '=' : alphabet[c & 63];
    }
    return 'sha256-' + output;
}

function asset(provider, path, bytes, sha256) {
    const repo = REPOSITORIES[provider];
    return Object.freeze({
        path,
        bytes,
        integrity: sha256SRI(sha256),
        url: `https://huggingface.co/${repo.name}/resolve/${repo.revision}/${path}`,
    });
}

// Dictionary data comes from the official pinned upstream revision, never the
// signed extension package. The user explicitly downloads it separately.
const ENGLISH_DICTIONARY = Object.freeze({
    provider: 'dictionary', variant: 'english',
    revision: '74790861f652b15e4ac49015a90074ad62a27690',
    assets: Object.freeze([{
        path: 'cmudict.dict',
        bytes: 3618488,
        integrity: sha256SRI('81917843c7f44ce2b094ac63873c2c7a4cf802040792c455ba3ca406891c3d22'),
        url: 'https://raw.githubusercontent.com/cmusphinx/cmudict/' +
            '74790861f652b15e4ac49015a90074ad62a27690/cmudict.dict',
    }]),
});

// Explain the provenance of explicitly downloaded model DATA, not the
// separately packaged JS/WASM runtimes. Link to the pinned upstream revision
// so the stated license cannot drift with a moving main branch.
export function modelDataProvenance(manifest) {
    if (manifest?.provider === 'dictionary' &&
        manifest.revision === ENGLISH_DICTIONARY.revision) {
        const base = 'https://github.com/cmusphinx/cmudict/';
        return {
            name: 'cmusphinx/cmudict', revision: manifest.revision,
            sourceUrl: base + 'tree/' + manifest.revision,
            license: 'CMUdict permissive license',
            licenseUrl: base + 'blob/' + manifest.revision + '/LICENSE',
        };
    }
    const repo = REPOSITORIES[manifest?.provider];
    if (!repo || manifest.revision !== repo.revision) {
        throw new RangeError('Unknown pinned model-data source');
    }
    const base = 'https://huggingface.co/' + repo.name + '/';
    const misaki = 'https://github.com/hexgrad/misaki/';
    return {
        name: repo.name, revision: repo.revision,
        sourceUrl: base + 'tree/' + repo.revision,
        license: 'Apache-2.0',
        licenseUrl: base + 'blob/' + repo.revision + '/README.md',
        ...(manifest.assets?.some(({ path }) => path === BRITISH_WORDS_PATH) && { words: {
            name: 'hexgrad/misaki', revision: BRITISH_WORDS_REVISION,
            sourceUrl: misaki + 'tree/' + BRITISH_WORDS_REVISION,
            license: 'Apache-2.0',
            licenseUrl: misaki + 'blob/' + BRITISH_WORDS_REVISION + '/LICENSE',
        } }),
    };
}

export function dictionaryManifest() {
    return { ...ENGLISH_DICTIONARY,
        assets: ENGLISH_DICTIONARY.assets.map(item => ({ ...item })) };
}

const VOICE_AF = asset('onnx', 'voices/af.bin', 524288,
    'a4f11d9d055a12bfa0db2668a3e4f0ef8fd1f1ccca69494479718e44dbf9e41a');
/**
 * British words for the British voices (#448), as CMUdict is American. Each of these voices
 * brings its own copy, so that one click installs all it needs.
 */
export const BRITISH_WORDS_PATH = 'gb_gold.json';
const BRITISH_WORDS_REVISION = 'fba1236595f2d2bf21d414ba6e57d25256afada3';
const BRITISH_WORDS = Object.freeze({
    path: BRITISH_WORDS_PATH,
    bytes: 2838552,
    integrity: sha256SRI('29e62f4b60261c88f7f3c2c7811ca3825978948090b72d2b27d565b729282f71'),
    url: `https://raw.githubusercontent.com/hexgrad/misaki/${BRITISH_WORDS_REVISION}/misaki/data/${BRITISH_WORDS_PATH}`,
});

/**
 * Voices that are downloaded one by one, so that existing onnx-q8 installs stay
 * ready (#60). Each passed the measurement in docs/onnx-model-measurements.md (#411, #448).
 */
const OPTIONAL_VOICES = Object.freeze([
    ['af_bella', 'f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b'],
    ['af_heart', 'd583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b'],
    ['af_nicole', 'cd2191ab31b914ed7b318416b0e4440fdf392ddad9106a060819aa600a64f59a'],
    ['am_fenrir', 'c27989f741f7ee34d273a39d8a595cc0837d35f5ced9a29b7cc162614616df43'],
    ['am_michael', '1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1'],
    ['am_puck', 'fcf73c989033e9233e0b98713eca600c8c74dcc1614b37009d5450ff4a2274a0'],
    ['bf_alice', '08afa6ba24da61ea5e8efa139e5aadc938d83f0a6da5a900adaf763ac1da5573'],
    ['bf_emma', '669fe0647f9dd04fcab92f1439a40eeb4c8b4ab1f82e4996fe3d918ce4a63b73'],
    ['bf_isabella', '3754352c4aaa46d17f27654ab7518d65b62ad6163a0f55a5f4330c2da2c4e94f'],
    ['bf_lily', '5e0ee32ebe64a467124976b14e69590746f1c4ce41a12b587a50c862edfea335'],
    ['bm_daniel', '6b3194bbceffb746733cbc22c8f593dd44e401a71d53895a2dca891bc595a1e8'],
    ['bm_fable', 'f889083196807b4adb15e9204252165f503b8d33d3982e681c52443c49d798f1'],
    ['bm_george', 'c4b235a4c1f2cd3b939fed08b899ce9385638b763f7b73a59616c4fc9bd6c9bc'],
    ['bm_lewis', 'b8f671cef828c30e66fdf0b0756a76bba58f6bb3398cbbf27058642acbcedb97'],
].map(([name, sha256]) => Object.freeze({
    name, variant: 'voice-' + name.replace('_', '-'),
    asset: asset('onnx', `voices/${name}.bin`, 522240, sha256),
    british: name.startsWith('b'),
})));

/** Catalogued ONNX voice binaries offered for playback selection. */
export function listOnnxVoiceAssets() {
    return Object.freeze([
        Object.freeze({
            // Bundled with onnx-q8 — not a separate download.
            path: VOICE_AF.path, bytes: VOICE_AF.bytes, label: 'af (pack)',
        }),
        ...OPTIONAL_VOICES.map(({ name, variant, british, asset: { path, bytes } }) => Object.freeze({
            path, bytes, label: name, voiceVariant: variant, british,
        })),
    ]);
}

/** Pinned manifest for an optional ONNX voice download (not the graph). */
export function manifestForOnnxVoiceAsset(voicePath) {
    const entry = listOnnxVoiceAssets().find(item => item.path === voicePath);
    if (!entry?.voiceVariant) {
        throw new RangeError('ONNX voice asset is not an optional catalog download: ' +
            String(voicePath));
    }
    return manifestForVariant('onnx', entry.voiceVariant);
}

const VARIANTS = Object.freeze({
    'mediapipe-cpu': Object.freeze({
        provider: 'mediapipe', variant: 'cpu', label: 'MediaPipe CPU (WASM)',
        assets: Object.freeze([asset('mediapipe', 'kokoro_int8_fp16.litertlm', 294783298,
            'e7b931ee5d4b7104012a838c9eee240d19ea69cb3ca269041a3274f83dbb7fa1')]),
    }),
    // Pin kept for integrity/cleanup; not listed until WebGPU adapter + correct
    // inference are verified (#58). Do not invent a product-offered GPU path.
    'mediapipe-gpu': Object.freeze({
        provider: 'mediapipe', variant: 'gpu',
        label: 'MediaPipe GPU (experimental / unverified)',
        offered: false,
        assets: Object.freeze([asset('mediapipe', 'kokoro_int8_gpu_fp16.litertlm', 294750530,
            '1ef178b127ec48c737daf17eabb4cea5f6b3ffbc510aced270fe5c267bbeac52')]),
    }),
    'onnx-q8': Object.freeze({
        provider: 'onnx', variant: 'q8', label: 'ONNX 8-bit CPU (WASM)',
        // The original 3.5-kB vocabulary/tokenizer mapping is incorporated as
        // data into the original extension-side tokenization implementation;
        // arbitrary text still requires a verified G2P frontend.
        // Default voice remains voices/af.bin only so upgrades stay ready;
        // additional voices are separate opt-in downloads (#60).
        assets: Object.freeze([
            asset('onnx', 'onnx/model_quantized.onnx', 92361116,
                'fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478'),
            VOICE_AF,
        ]),
    }),
    // Left out: q8f16 gives broken audio (NaN) for ordinary sentences, see
    // docs/onnx-model-measurements.md. "Remove obsolete" deletes installed copies.
    ...Object.fromEntries(OPTIONAL_VOICES.map(({ name, variant, british, asset: voice }) => [
        'onnx-' + variant, Object.freeze({
            provider: 'onnx', variant,
            label: `ONNX voice: ${name} (${british ? 'British, ' : ''}optional)`,
            assets: Object.freeze(british ? [voice, BRITISH_WORDS] : [voice]),
        }),
    ])),
});

function summarizeVariant(entry) {
    return {
        key: entry.provider + '-' + entry.variant,
        label: entry.label,
        provider: entry.provider,
        variant: entry.variant,
        totalBytes: entry.assets.reduce((sum, item) => sum + item.bytes, 0),
        offered: entry.offered !== false,
    };
}

/** All pinned model-data variants, including ones gated out of product UI. */
export function listPinnedModelVariants() {
    return Object.values(VARIANTS).map(summarizeVariant);
}

/** Product-offered variants only (test-page download/test UI). */
export function listModelVariants() {
    return listPinnedModelVariants().filter(entry => entry.offered);
}

export function manifestForVariant(provider, variant) {
    const entry = VARIANTS[provider + '-' + variant];
    if (!entry || entry.provider !== provider) throw new RangeError('Unsupported Kokoro model variant');
    const repo = REPOSITORIES[provider];
    return { provider, variant, revision: repo.revision, assets: entry.assets.map(a => ({ ...a })) };
}
