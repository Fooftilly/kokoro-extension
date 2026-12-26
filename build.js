const fs = require('fs');
const path = require('path');
const Module = require('module');
const { execSync } = require('child_process');
const AdmZip = require('adm-zip');
const babel = require('@babel/core');

const { bundleEpubjs } = require('./scripts/bundle-epubjs');
const pkg = require('./package.json');

const EXTENSION_NAME = 'Kokoro TTS Sender';
const EXTENSION_VERSION = pkg.version;
const DESCRIPTION = pkg.description;

const SRC_FILES = [
    'background.js',
    'content.js',
    'overlay-position.js',
    'floating-mic-position.js',
    'page-spoken-highlight.js',
    'overlay.css',
    'overlay.html',
    'overlay.js',
    'popup.css',
    'popup.html',
    'popup.js',
    'api-client.js',
    'tts-providers.js',
    'local-voice-mixing.js',
    'site-profiles.js',
    'read-later.js',
    'read-later-panel.js',
    'toolbar-status.js',
    'local-model-readiness.js',
    'backend-disclosure.js',
    'gpu-execution-disclosure.js',
    'broader-g2p-disclosure.js',
    'store-signing-disclosure.js',
    'benchmark.html',
    'benchmark.css',
    'benchmark-capabilities.js',
    'benchmark-page.js',
    'model-manager-page.js',
    'server-audio-playback-start.js',
    'mediasource-progressive-ttfa.js',
    'local-cancel-join.js',
    'longer-shared-english-sample.js',
    'text-processor.js',
    'other-language-numbers.js',
    'pronunciation-dictionary.js',
    'voice-presets.js',
    'voice-preview.js',
    'pronunciation-import.html',
    'pronunciation-import.js',
    'audio-manager.js',
    'audio-export.js',
    'ogg-opus.js',
    'sentence-pauses.js',
    'louder-audio.js',
    'spoken-words.js',
    'word-highlight.js',
    'sleep-timer.js',
    'time-left.js',
    'player-window.js',
    'active-player.js',
    'server-clip.js',
    'mp3-to-mp4.js',
    'skip-rules.js',
    'media-controls.js',
    'document-export-limits.js',
    'model-data-store.js',
    'sha256-stream.js',
    'model-data-lock.js',
    'onnx-kokoro-inputs.js',
    'model-catalog.js',
    'mediapipe-provider.js',
    'mediapipe-worker.js',
    'onnx-provider.js',
    'pcm-wav.js',
    'phoneme-tokenizer.js',
    'english-g2p.js',
    'british-english-words.js',
    'english-numbers.js',
    'english-word-forms.js',
    'dom-utils.js',
    'transliteration-lite.js',
    'theme-init.js',
    'reader.html',
    'reader.js',
    'reader-progress.js',
    'document-formats.js',
    'docx-reader.js',
    'pdf-reader.js',
    'reader.css'
];

const ICONS_DIR = 'icons';

const POLYFILL_SRC = 'node_modules/webextension-polyfill/dist/browser-polyfill.min.js';
const POLYFILL_DEST = 'browser-polyfill.min.js';

const READABILITY_SRC = 'node_modules/@mozilla/readability/Readability.js';
const READABILITY_DEST = 'readability.js';

const COMPROMISE_SRC = 'node_modules/compromise/builds/compromise.js';
const COMPROMISE_DEST = 'compromise.js';
const COMPROMISE_DATES_SRC = 'node_modules/compromise-dates/builds/compromise-dates.min.js';
const COMPROMISE_DATES_DEST = 'compromise-dates.min.js';
const COMPROMISE_NUMBERS_SRC = 'node_modules/compromise-numbers/builds/compromise-numbers.min.js';
const COMPROMISE_NUMBERS_DEST = 'compromise-numbers.min.js';

const TRANSLITERATION_SRC = 'transliteration-lite.js';
const TRANSLITERATION_DEST = 'transliteration-lite.js';

const DOMPURIFY_SRC = 'node_modules/dompurify/dist/purify.js';
const DOMPURIFY_DEST = 'purify.js';

// Made from the source files of epub.js, without the parts that the reader never uses (#445).
const EPUBJS_DEST = 'epub.min.js';
const EPUBJS_LICENSES_DEST = 'epubjs-LICENSES.txt';

const JSZIP_SRC = 'node_modules/jszip/dist/jszip.min.js';
const JSZIP_DEST = 'jszip.min.js';

// Packaged PDF.js (Apache-2.0) for local text PDF reading — never load from CDN.
// Use the legacy build so Map.prototype.getOrInsertComputed is polyfilled for
// Firefox 142 (manifest strict_min_version). Modern build needs Firefox 144+.
const PDFJS_SRC = 'node_modules/pdfjs-dist/legacy/build/pdf.min.mjs';
const PDFJS_DEST = 'pdf.min.mjs';
const PDFJS_WORKER_SRC = 'node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs';
const PDFJS_WORKER_DEST = 'pdf.worker.min.mjs';
const PDFJS_CMAPS_SRC = 'node_modules/pdfjs-dist/cmaps';
const PDFJS_CMAPS_DEST = 'cmaps';
const PDFJS_LICENSE_SRC = 'node_modules/pdfjs-dist/LICENSE';
const PDFJS_LICENSE_DEST = 'pdfjs-LICENSE';

// Executable TTS SDKs and WASM ship inside the signed extension package.
// Model weights/data are downloaded separately, only with user consent.
const RUNTIME_FILES = [
    ['node_modules/@mediapipe/tasks-audio/audio_bundle.mjs', 'runtimes/mediapipe/audio_bundle.mjs'],
    ['node_modules/onnxruntime-web/dist/ort.wasm.bundle.min.mjs', 'runtimes/onnx/ort.wasm.bundle.min.mjs'],
    ['node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs', 'runtimes/onnx/ort-wasm-simd-threaded.mjs'],
    ['node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', 'runtimes/onnx/ort-wasm-simd-threaded.wasm'],
];
const RUNTIME_DIRS = [
    ['node_modules/@mediapipe/tasks-audio/wasm', 'runtimes/mediapipe/wasm'],
];



function copyFile(src, dest) {
    fs.copyFileSync(src, dest);
}

function copyDir(src, dest) {
    if (!fs.existsSync(dest)) {
        fs.mkdirSync(dest, { recursive: true });
    }
    const entries = fs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
        const srcPath = path.join(src, entry.name);
        const destPath = path.join(dest, entry.name);
        if (entry.isDirectory()) {
            copyDir(srcPath, destPath);
        } else {
            copyFile(srcPath, destPath);
        }
    }
}

function createManifest(browser) {
    const commonManifest = {
        manifest_version: 3,
        name: EXTENSION_NAME,
        version: EXTENSION_VERSION,
        description: DESCRIPTION,
        homepage_url: pkg.homepage,
        permissions: [
            "contextMenus",
            "storage",
            "activeTab",
            "notifications",
            "scripting",
            "alarms"
            // "downloads" is added conditionally below if needed, or kept common
        ],
        host_permissions: [
            "http://127.0.0.1/*",
            "http://localhost/*"
        ],
        optional_host_permissions: [
            "*://*/*"
        ],
        action: {
            default_popup: "popup.html",
            default_icon: {
                "48": "icons/icon48.png",
                "128": "icons/icon128.png"
            }
        },
        icons: {
            "48": "icons/icon48.png",
            "128": "icons/icon128.png"
        },
        content_scripts: [
            {
                matches: ["<all_urls>"],
                // Polyfill must be loaded before other scripts in content scripts context? 
                // Actually for content scripts, we inject it.
                js: [
                    "browser-polyfill.min.js",
                    "readability.js",
                    "overlay-position.js",
                    "floating-mic-position.js",
                    "page-spoken-highlight.js",
                    "content.js"
                ]
            }
        ],
        web_accessible_resources: [
            {
                resources: ["overlay.html", "overlay.css", "overlay.js", "overlay-position.js", "floating-mic-position.js", "page-spoken-highlight.js", "text-processor.js", "other-language-numbers.js", "pronunciation-dictionary.js", "audio-manager.js", "audio-export.js", "ogg-opus.js", "spoken-words.js", "word-highlight.js", "louder-audio.js", "sentence-pauses.js", "sleep-timer.js", "time-left.js", "player-window.js", "active-player.js", "server-clip.js", "mp3-to-mp4.js", "skip-rules.js", "media-controls.js", "document-export-limits.js", "model-data-lock.js", "dom-utils.js", "browser-polyfill.min.js",
                    "compromise.js", "compromise-dates.min.js", "compromise-numbers.min.js",
                    "transliteration-lite.js", "purify.js", "theme-init.js",
                    "reader.html", "reader.js", "reader-progress.js", "read-later.js", "read-later-panel.js", "reader.css", "document-formats.js", "docx-reader.js",
                    "pdf-reader.js", "pdf.min.mjs", "pdf.worker.min.mjs",
                    "cmaps/*",
                    "epub.min.js", "jszip.min.js"],
                matches: ["<all_urls>"]
            }
        ],
        content_security_policy: {
            // Packaged WASM inference needs this narrow extension-page CSP permission.
            // No eval of JS or remote code is permitted.
            extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';"
        },
        commands: {
            "open-reader": {
                "suggested_key": {
                    "default": "Alt+M"
                },
                "description": "Open Document"
            },
            "read-article": {
                "suggested_key": {
                    "default": "Alt+A"
                },
                "description": "Read Article with Kokoro TTS"
            },
            "nav-next": {
                "suggested_key": {
                    "default": "Alt+Period"
                },
                "description": "Next Sentence"
            },
            "nav-prev": {
                "suggested_key": {
                    "default": "Alt+Comma"
                },
                "description": "Previous Sentence"
            },
            "close-overlay": {
                "suggested_key": {
                    "default": "Alt+W"
                },
                "description": "Close Overlay"
            }
        }
    };

    // Browser specific overrides
    if (browser === 'chrome') {
        // Chrome limit is 4 default shortcuts. 
        // We remove the default key for "open-reader" (EPUB) in Chrome.
        if (commonManifest.commands["open-reader"]) {
            delete commonManifest.commands["open-reader"].suggested_key;
        }

        commonManifest.permissions.push("downloads");
        commonManifest.background = {
            service_worker: "background.js"
        };
        // Chrome doesn't support browser_specific_settings usually
    } else if (browser === 'firefox') {
        commonManifest.permissions.push("downloads");
        commonManifest.background = {
            scripts: [
                "browser-polyfill.min.js",
                "tts-providers.js",
                "local-voice-mixing.js",
                "site-profiles.js",
                "read-later.js",
                "toolbar-status.js",
                "model-catalog-lite.js",
                "local-model-readiness.js",
                "pronunciation-dictionary.js",
                "background.js",
            ]
        };
        commonManifest.browser_specific_settings = {
            gecko: {
                id: "{e4a64387-5c02-4809-a10c-982329d47225}",
                strict_min_version: "142.0" // Bumped to 142 for data_collection_permissions support (Android too)
            }
        };
        // Add data_collection_permissions as required by Firefox
        // Error "must NOT have fewer than 1 items".
        // Docs: "Must contain the value none, or one or more of..."
        // So we use ["none"].
        commonManifest.browser_specific_settings.gecko.data_collection_permissions = {
            required: ["none"]
        };
    }

    return JSON.stringify(commonManifest, null, 2);
}

/** Load ES-module catalog via Babel so build can emit a classic SW-safe lite snapshot. */
function loadModelCatalogCjs() {
    const file = path.join(__dirname, 'model-catalog.js');
    const { code } = babel.transformFileSync(file, {
        presets: [['@babel/preset-env', { modules: 'commonjs' }]],
        babelrc: false,
        configFile: false,
    });
    const mod = new Module(file);
    mod.filename = file;
    mod.paths = Module._nodeModulePaths(path.dirname(file));
    mod._compile(code, file);
    return mod.exports;
}

/**
 * Classic script for Chrome SW / Firefox background pages: pinned manifests only.
 * Avoids dynamic import() which Chrome extension service workers reject (#208).
 */
function writeModelCatalogLite(destPath) {
    const catalog = loadModelCatalogCjs();
    const onnxVoices = catalog.listOnnxVoiceAssets();
    const onnxVoiceManifests = {};
    for (const voice of onnxVoices) {
        if (voice.voiceVariant) {
            onnxVoiceManifests[voice.path] = catalog.manifestForOnnxVoiceAsset(voice.path);
        }
    }
    const lite = {
        mediapipe: {
            cpu: catalog.manifestForVariant('mediapipe', 'cpu'),
            gpu: catalog.manifestForVariant('mediapipe', 'gpu'),
        },
        onnx: {
            q8: catalog.manifestForVariant('onnx', 'q8'),
        },
        dictionary: catalog.dictionaryManifest(),
        onnxVoices,
        onnxVoiceManifests,
    };
    const body = [
        '/* Generated by build.js from model-catalog.js — do not edit. */',
        '(function (root) {',
        "'use strict';",
        'var KokoroModelCatalogLite = ' + JSON.stringify(lite) + ';',
        'root.KokoroModelCatalogLite = KokoroModelCatalogLite;',
        "if (typeof module !== 'undefined' && module.exports) module.exports = KokoroModelCatalogLite;",
        '}(typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : this)));',
        '',
    ].join('\n');
    fs.writeFileSync(destPath, body);
}

async function build() {
    const skipTests = process.argv.includes('--skip-tests');
    if (!skipTests) {
        console.log('Running tests...');
        try {
            execSync('npm test', { stdio: 'inherit' });
        } catch (e) {
            console.error('Tests failed. Build aborted.');
            process.exit(1);
        }
    } else {
        console.log('Skipping tests (--skip-tests).');
    }

    const epubjs = await bundleEpubjs();
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
        fs.rmSync(distDir, { recursive: true, force: true });
    }
    fs.mkdirSync(distDir);

    const browsers = ['chrome', 'firefox'];

    browsers.forEach(browser => {
        const browserDist = path.join(distDir, browser);
        fs.mkdirSync(browserDist);

        // Copy source files
        SRC_FILES.forEach(file => {
            copyFile(path.join(__dirname, file), path.join(browserDist, file));
        });

        // Classic catalog snapshot for background local readiness (no SW dynamic import).
        writeModelCatalogLite(path.join(browserDist, 'model-catalog-lite.js'));

        // Copy icons
        copyDir(path.join(__dirname, ICONS_DIR), path.join(browserDist, ICONS_DIR));
        // Attribution for user-downloaded CMUdict, but not the large dictionary.
        const licenseTarget = path.join(browserDist, 'data');
        fs.mkdirSync(licenseTarget, { recursive: true });
        copyFile(path.join(__dirname, 'data', 'CMUDICT_LICENSE'),
            path.join(licenseTarget, 'CMUDICT_LICENSE'));

        // Copy polyfill
        copyFile(path.join(__dirname, POLYFILL_SRC), path.join(browserDist, POLYFILL_DEST));

        // Copy readability
        copyFile(path.join(__dirname, READABILITY_SRC), path.join(browserDist, READABILITY_DEST));

        // Copy compromise (nlp)
        copyFile(path.join(__dirname, COMPROMISE_SRC), path.join(browserDist, COMPROMISE_DEST));
        copyFile(path.join(__dirname, COMPROMISE_DATES_SRC), path.join(browserDist, COMPROMISE_DATES_DEST));
        copyFile(path.join(__dirname, COMPROMISE_NUMBERS_SRC), path.join(browserDist, COMPROMISE_NUMBERS_DEST));

        // Copy transliteration
        copyFile(path.join(__dirname, TRANSLITERATION_SRC), path.join(browserDist, TRANSLITERATION_DEST));

        // Copy dompurify
        copyFile(path.join(__dirname, DOMPURIFY_SRC), path.join(browserDist, DOMPURIFY_DEST));

        // Write epubjs, copy jszip
        fs.writeFileSync(path.join(browserDist, EPUBJS_DEST), epubjs.code);
        fs.writeFileSync(path.join(browserDist, EPUBJS_LICENSES_DEST), epubjs.licenses);
        copyFile(path.join(__dirname, JSZIP_SRC), path.join(browserDist, JSZIP_DEST));

        // Copy PDF.js + worker + packed CMaps + Apache-2.0 license (same-origin; never CDN).
        copyFile(path.join(__dirname, PDFJS_SRC), path.join(browserDist, PDFJS_DEST));
        copyFile(path.join(__dirname, PDFJS_WORKER_SRC),
            path.join(browserDist, PDFJS_WORKER_DEST));
        copyFile(path.join(__dirname, PDFJS_LICENSE_SRC),
            path.join(browserDist, PDFJS_LICENSE_DEST));
        copyDir(path.join(__dirname, PDFJS_CMAPS_SRC),
            path.join(browserDist, PDFJS_CMAPS_DEST));


        // Always copy official SDK executables locally; never load executable CDN assets.
        for (const [src, dest] of RUNTIME_FILES) {
            const target = path.join(browserDist, dest);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            copyFile(path.join(__dirname, src), target);
        }
        for (const [src, dest] of RUNTIME_DIRS) {
            copyDir(path.join(__dirname, src), path.join(browserDist, dest));
        }

        // Generate Manifest
        const manifest = createManifest(browser);
        fs.writeFileSync(path.join(browserDist, 'manifest.json'), manifest);

        console.log(`Built ${browser} extension in dist/${browser}`);
    });
    // Check for --package flag
    if (process.argv.includes('--package')) {
        console.log('Packaging extensions...');
        const packageDir = path.join(distDir, 'package');
        if (!fs.existsSync(packageDir)) {
            fs.mkdirSync(packageDir);
        }
        packageChrome(path.join(distDir, 'chrome'), packageDir);
        packageFirefox(path.join(distDir, 'firefox'), packageDir);
    }
    if (process.argv.includes('--source')) {
        console.log('Creating source package...');
        packageSource(__dirname);
    }
}

function packageChrome(sourceDir, outputDir) {
    try {
        const zipName = `kokoro-extension-chrome-${EXTENSION_VERSION}.zip`;
        const outputPath = path.join(outputDir, zipName);

        // Remove existing zip if any
        if (fs.existsSync(outputPath)) {
            fs.unlinkSync(outputPath);
        }

        console.log(`Creating Chrome package: ${zipName}`);

        const zip = new AdmZip();
        // Add local folder to the zip
        zip.addLocalFolder(sourceDir);
        // Write the zip to disk
        zip.writeZip(outputPath);

        console.log(`Chrome package created at ${outputPath}`);
    } catch (error) {
        console.error('Error packaging for Chrome:', error.message);
        throw error;
    }
}

function packageFirefox(sourceDir, outputDir) {
    try {
        console.log('Creating Firefox package using web-ext...');
        const zipName = `kokoro-extension-firefox-${EXTENSION_VERSION}.zip`;
        const webExtBin = path.join(__dirname, 'node_modules', '.bin', 'web-ext');
        // --filename is relative to artifacts-dir
        execSync(
            `"${webExtBin}" build --source-dir "${sourceDir}" --artifacts-dir "${outputDir}" --filename "${zipName}" --overwrite-dest`,
            { stdio: 'inherit' }
        );
        console.log(`Firefox package created: ${path.join(outputDir, zipName)}`);
    } catch (error) {
        console.error('Error packaging for Firefox:', error.message);
        throw error;
    }
}

function packageSource(rootDir) {
    try {
        const zipName = 'kokoro-extension-source.zip';
        // Change output directory to dist/source-zip
        const distDir = path.join(rootDir, 'dist');
        const outputDir = path.join(distDir, 'source-zip');

        if (!fs.existsSync(outputDir)) {
            fs.mkdirSync(outputDir, { recursive: true });
        }

        const outputPath = path.join(outputDir, zipName);

        // Remove existing zip if any
        if (fs.existsSync(outputPath)) {
            fs.unlinkSync(outputPath);
        }

        console.log(`Creating source package: ${zipName}`);

        const zip = new AdmZip();

        const entries = fs.readdirSync(rootDir, { withFileTypes: true });
        for (const entry of entries) {
            const entryName = entry.name;
            const fullPath = path.join(rootDir, entryName);

            // Exclude ignored folders and files
            // Also exclude the zip itself if it was in root (though we moved it now)
            if (['node_modules', 'dist', '.git', '.gitignore', zipName].includes(entryName)) {
                continue;
            }

            if (entry.isDirectory()) {
                zip.addLocalFolder(fullPath, entryName);
            } else {
                zip.addLocalFile(fullPath);
            }
        }

        zip.writeZip(outputPath);
        console.log(`Source package created at ${outputPath}`);
    } catch (error) {
        console.error('Error packaging source:', error.message);
    }
}

build().catch((error) => {
    console.error(error);
    process.exit(1);
});
