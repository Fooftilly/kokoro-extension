import js from '@eslint/js';
import globals from 'globals';

/**
 * High-signal ESLint for extension source + tests.
 * Globals and sourceType are scoped so `no-undef` / parse mode match how files ship.
 */
const sharedRules = {
  'no-unused-vars': 'off',
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-constant-condition': ['error', { checkLoops: false }],
  'no-cond-assign': ['error', 'except-parens'],
  eqeqeq: ['error', 'smart'],
  'no-throw-literal': 'error',
  'no-unsafe-finally': 'error',
  'no-debugger': 'error',
  'no-duplicate-imports': 'error',
  'no-redeclare': 'error',
  'no-undef': 'error',
  // Existing codebase — avoid Stage 1 style churn
  'no-var': 'off',
  'prefer-const': 'off',
  'no-useless-assignment': 'off',
  'no-useless-escape': 'off',
  'no-misleading-character-class': 'off',
  'preserve-caught-error': 'off',
  'no-eval': 'error',
};

const extensionGlobals = {
  ...globals.browser,
  ...globals.webextensions,
  importScripts: 'readonly',
  Readability: 'readonly',
  ePub: 'readonly',
  nlp: 'readonly',
  DOMPurify: 'readonly',
};

export default [
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'coverage/**',
      '.stryker-tmp/**',
      'reports/**',
      'assets/**',
      'eslint.config.mjs',
    ],
  },
  js.configs.recommended,
  // Classic scripts: SW / content / popup / plain <script src> (no type=module)
  {
    files: [
      'background.js',
      'content.js',
      'popup.js',
      'api-client.js',
      'overlay-position.js',
      'floating-mic-position.js',
      'page-spoken-highlight.js',
      'theme-init.js',
      'transliteration-lite.js',
      'tts-providers.js',
      'local-voice-mixing.js',
      'site-profiles.js',
      'read-later.js',
      'pronunciation-dictionary.js',
      'voice-presets.js',
      'voice-preview.js',
      'pronunciation-import.js',
      'toolbar-status.js',
      'local-model-readiness.js',
      'backend-disclosure.js',
      'gpu-execution-disclosure.js',
      'benchmark-capabilities.js',
      'benchmark-page.js',
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: extensionGlobals,
    },
    rules: sharedRules,
  },
  // ES modules: overlay/reader entrypoints and their import graph
  {
    files: [
      'overlay.js',
      'reader.js',
      'reader-progress.js',
      'document-formats.js',
      'docx-reader.js',
      'pdf-reader.js',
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
      'read-later-panel.js',
      'media-controls.js',
      'document-export-limits.js',
      'model-data-store.js',
      'onnx-kokoro-inputs.js',
      'model-catalog.js',
      'mediapipe-provider.js',
      'mediapipe-worker.js',
      'onnx-provider.js',
      'pcm-wav.js',
      'phoneme-tokenizer.js',
      'model-manager-page.js',
      'server-audio-playback-start.js',
      'mediasource-progressive-ttfa.js',
      'local-cancel-join.js',
      'store-signing-disclosure.js',
      'broader-g2p-disclosure.js',
      'dom-utils.js',
      'text-processor.js',
      'other-language-numbers.js',
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: extensionGlobals,
    },
    rules: sharedRules,
  },
  // Classic scripts that optionally export for Jest via CJS interop
  {
    files: ['content.js', 'api-client.js', 'overlay-position.js', 'floating-mic-position.js', 'page-spoken-highlight.js', 'benchmark-capabilities.js', 'tts-providers.js', 'local-voice-mixing.js', 'site-profiles.js', 'read-later.js', 'pronunciation-dictionary.js', 'voice-presets.js', 'voice-preview.js', 'toolbar-status.js', 'local-model-readiness.js', 'backend-disclosure.js', 'gpu-execution-disclosure.js', 'broader-g2p-disclosure.js', 'store-signing-disclosure.js', 'longer-shared-english-sample.js'],
    languageOptions: {
      globals: {
        module: 'readonly',
        require: 'readonly',
        window: 'readonly',
      },
    },
  },
  {
    files: ['benchmark-page.js'],
    languageOptions: {
      globals: { KokoroBenchmark: 'readonly' },
    },
  },
  {
    files: ['model-manager-page.js'],
    languageOptions: {
      globals: { KokoroBackendDisclosure: 'readonly' },
    },
  },
  // background.js uses require / module.exports in its Jest CommonJS harness.
  {
    files: ['background.js'],
    languageOptions: { globals: { require: 'readonly', module: 'readonly' } },
  },
  // content.js depends on overlay-position / floating-mic / page-spoken-highlight
  {
    files: ['content.js'],
    languageOptions: {
      globals: {
        KokoroOverlayPosition: 'readonly',
        KokoroFloatingMicPosition: 'readonly',
        KokoroPageSpokenHighlight: 'readonly',
      },
    },
  },
  // popup.js uses helpers from api-client.js / local-voice-mixing.js / backend-disclosure.js
  {
    files: ['popup.js'],
    languageOptions: {
      globals: {
        KokoroLocalVoiceMixing: 'readonly',
        KokoroBackendDisclosure: 'readonly',
        normalizeVoiceEntry: 'readonly',
        normalizeVoiceIds: 'readonly',
        parseVoicesResponse: 'readonly',
        classifyApiFailure: 'readonly',
        messageForKind: 'readonly',
        resolveBackendStatus: 'readonly',
        probeApiConnection: 'readonly',
        fetchNormalizedVoices: 'readonly',
        fetchWithTimeout: 'readonly',
        VOICE_PREFIXES: 'readonly',
        DEFAULT_FETCH_TIMEOUT_MS: 'readonly',
        module: 'readonly',
      },
    },
  },
  {
    files: ['build.js', 'jest.config.js', 'knip.config.js', 'scripts/bundle-epubjs.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: sharedRules,
  },
  // Node ESM scripts include Playwright-evaluated code that executes in a browser.
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser,
        ...globals.webextensions,
        chrome: 'readonly',
      },
    },
    rules: sharedRules,
  },
  {
    files: ['tests/**/*.{js,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.jest,
        ...globals.webextensions,
        Readability: 'readonly',
        ePub: 'readonly',
        nlp: 'readonly',
        DOMPurify: 'readonly',
      },
    },
    rules: {
      ...sharedRules,
      // tests/transliteration.test.js loads the lite module via eval in a harness
      'no-eval': 'off',
    },
  },
];
