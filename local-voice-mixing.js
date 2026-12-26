// Local vs FastAPI voice-preference policy (#59).
// Classic script for popup + CommonJS for Jest. No network I/O.
(function () {
    'use strict';

    const DEFAULT_MEDIAPIPE_VOICE = 'af_heart';
    /**
     * Kokoro-82M MediaPipe voice IDs (54), grouped for the popup curated select (#194 item 6).
     * Source: MediaPipe Text-to-Speech / litert-community Kokoro-82M docs.
     */
    const MEDIAPIPE_VOICE_GROUPS = Object.freeze([
        Object.freeze({
            label: 'English (American)',
            voices: Object.freeze([
                'af_alloy', 'af_aoede', 'af_bella', 'af_heart', 'af_jessica', 'af_kore',
                'af_nicole', 'af_nova', 'af_river', 'af_sarah', 'af_sky',
                'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam',
                'am_michael', 'am_onyx', 'am_puck', 'am_santa',
            ]),
        }),
        Object.freeze({
            label: 'English (British)',
            voices: Object.freeze([
                'bf_alice', 'bf_emma', 'bf_isabella', 'bf_lily',
                'bm_daniel', 'bm_fable', 'bm_george', 'bm_lewis',
            ]),
        }),
        Object.freeze({
            label: 'Spanish',
            voices: Object.freeze(['ef_dora', 'em_alex', 'em_santa']),
        }),
        Object.freeze({
            label: 'French',
            voices: Object.freeze(['ff_siwis']),
        }),
        Object.freeze({
            label: 'Hindi',
            voices: Object.freeze(['hf_alpha', 'hf_beta', 'hm_omega', 'hm_psi']),
        }),
        Object.freeze({
            label: 'Italian',
            voices: Object.freeze(['if_sara', 'im_nicola']),
        }),
        Object.freeze({
            label: 'Portuguese (Brazilian)',
            voices: Object.freeze(['pf_dora', 'pm_alex', 'pm_santa']),
        }),
        Object.freeze({
            label: 'Mandarin Chinese',
            voices: Object.freeze([
                'zf_xiaobei', 'zf_xiaoni', 'zf_xiaoxiao', 'zf_xiaoyi',
                'zm_yunjian', 'zm_yunxi', 'zm_yunxia', 'zm_yunyang',
            ]),
        }),
        Object.freeze({
            label: 'Japanese',
            voices: Object.freeze([
                'jf_alpha', 'jf_gongitsune', 'jf_nezumi', 'jf_tebukuro', 'jm_kumo',
            ]),
        }),
    ]);
    /** The first letter of a voice ID is its language, also on the Kokoro server. */
    const VOICE_LANGUAGES = new Map(MEDIAPIPE_VOICE_GROUPS.map(
        ({ label, voices }) => [voices[0][0], label]));
    const OTHER_VOICES = 'Other';

    function voiceLanguage(voiceId) {
        return VOICE_LANGUAGES.get(voiceId.charAt(0).toLowerCase()) || OTHER_VOICES;
    }

    /** 0 for "A+", 1 for "A", and so on. Unknown grades come last. */
    function gradeRank(grade) {
        const [, letter, sign] = /^([A-F])([+-]?)$/.exec(grade || '') || [];
        return letter ? 'ABCDEF'.indexOf(letter) * 3 + ['+', '', '-'].indexOf(sign) : Infinity;
    }

    /**
     * Voices of the server by language (#408), and in each language by name or
     * by grade (#409).
     * @param {string[]} voices
     * @param {Map<string, { grade: string }>} qualities
     * @param {'name'|'quality'} order
     */
    function groupServerVoices(voices, qualities, order) {
        const rank = (id) => (order === 'quality' ? gradeRank(qualities.get(id)?.grade) : 0);
        const sorted = [...voices].sort((a, b) => {
            const [rankA, rankB] = [rank(a), rank(b)];
            return rankA === rankB ? a.localeCompare(b) : rankA - rankB;
        });
        return [...VOICE_LANGUAGES.values(), OTHER_VOICES]
            .map((label) => ({ label, voices: sorted.filter((id) => voiceLanguage(id) === label) }))
            .filter((group) => group.voices.length > 0);
    }

    /** The server reads a whole text in the language of the first voice of a mix. */
    function mixedLanguageNote(voiceIds) {
        const [first, ...others] = voiceIds.map(voiceLanguage)
            .map((label) => label.replace(/ \(.*/, '')); // "English" is one language here
        if (!first || others.every((language) => language === first)) return '';
        return first === OTHER_VOICES
            ? 'These voices speak different languages. The server reads the whole text in the language of the first one.'
            : 'These voices speak different languages. The server reads the whole text as ' + first +
                ', the language of the first one.';
    }

    const MEDIAPIPE_VOICE_IDS = Object.freeze(
        MEDIAPIPE_VOICE_GROUPS.flatMap((group) => group.voices));
    const MEDIAPIPE_VOICE_ID_SET = new Set(MEDIAPIPE_VOICE_IDS);
    /** Default ONNX voice binary (American English pack). */
    const ONNX_FIXED_VOICE_ASSET = 'voices/af.bin';
    /** The ONNX voices of model-catalog.js, in the same order (#60, #411, #448). */
    const ONNX_VOICE_ASSETS = Object.freeze([
        'af', 'af_bella', 'af_heart', 'af_nicole', 'am_fenrir', 'am_michael', 'am_puck',
        'bf_alice', 'bf_emma', 'bf_isabella', 'bf_lily',
        'bm_daniel', 'bm_fable', 'bm_george', 'bm_lewis',
    ].map((name) => `voices/${name}.bin`));
    const LOCAL_VOICE_ID_RE = /^[a-z]{2}_[a-z]+$/;

    function normalizeLocalVoiceId(value) {
        if (typeof value !== 'string') return DEFAULT_MEDIAPIPE_VOICE;
        const trimmed = value.trim().toLowerCase();
        return LOCAL_VOICE_ID_RE.test(trimmed) ? trimmed : DEFAULT_MEDIAPIPE_VOICE;
    }

    function isKnownMediaPipeVoice(voiceId) {
        return MEDIAPIPE_VOICE_ID_SET.has(voiceId);
    }

    /**
     * Fill a <select> with curated Kokoro-82M voices (optgroups). Preserves a
     * custom ID as an extra option when it is valid but not in the catalog.
     */
    function populateMediaPipeVoiceSelect(selectEl, selectedId) {
        if (!selectEl || selectEl.tagName !== 'SELECT') return DEFAULT_MEDIAPIPE_VOICE;
        const voiceId = normalizeLocalVoiceId(selectedId);
        selectEl.textContent = '';
        for (const group of MEDIAPIPE_VOICE_GROUPS) {
            const optgroup = document.createElement('optgroup');
            optgroup.label = group.label;
            for (const id of group.voices) {
                const option = document.createElement('option');
                option.value = id;
                option.textContent = id;
                optgroup.appendChild(option);
            }
            selectEl.appendChild(optgroup);
        }
        if (!isKnownMediaPipeVoice(voiceId)) {
            const customGroup = document.createElement('optgroup');
            customGroup.label = 'Custom';
            const option = document.createElement('option');
            option.value = voiceId;
            option.textContent = voiceId + ' (custom)';
            customGroup.appendChild(option);
            selectEl.appendChild(customGroup);
        }
        selectEl.value = voiceId;
        return voiceId;
    }

    function isLocalBackend(backend) {
        return backend === 'mediapipe' || backend === 'onnx';
    }

    /**
     * Official MediaPipe TextToSpeech exposes a single SynthesisOptions.voiceId
     * (no blend). ONNX catalog currently ships one voice binary (voices/af.bin);
     * style-vector interpolation exists in onnx-kokoro-inputs.js for future
     * multi-voice assets but is not a high-level runtime mixer yet.
     */
    function weightedMixingSupported(backend) {
        return backend === 'fastapi';
    }

    function localVoiceLimitationNote(backend) {
        if (backend === 'mediapipe') {
            return 'MediaPipe accepts one voice ID per utterance (official SynthesisOptions.voiceId). ' +
                'Weighted mixes such as af_sarah(5)+af_nicole(3) apply only to the Kokoro server. ' +
                'Your server voice mixer and ONNX voice asset preference are stored separately ' +
                'and are never discarded when using MediaPipe.';
        }
        if (backend === 'onnx') {
            return 'ONNX playback uses one voice asset at a time: voices/af.bin, or a voice that you ' +
                'downloaded on the TTS backends page, such as af_bella. ' +
                'Choose the asset below; weighted FastAPI mixes and the MediaPipe voice ID stay ' +
                'saved separately. Style-vector blending remains available in-repo for future ' +
                'mixes; do not mix PCM from multiple full syntheses.';
        }
        return '';
    }

    /** Prefer mediaPipeVoice; fall back to legacy shared localVoice once. */
    function mediaPipeVoiceFromSettings(settings) {
        const source = settings && typeof settings === 'object' ? settings : {};
        if (typeof source.mediaPipeVoice === 'string' && source.mediaPipeVoice.trim()) {
            return normalizeLocalVoiceId(source.mediaPipeVoice);
        }
        return normalizeLocalVoiceId(source.localVoice);
    }

    function normalizeOnnxVoiceAsset(value) {
        if (typeof value !== 'string') return ONNX_FIXED_VOICE_ASSET;
        const trimmed = value.trim();
        return ONNX_VOICE_ASSETS.includes(trimmed) ? trimmed : ONNX_FIXED_VOICE_ASSET;
    }

    function onnxVoiceAssetFromSettings(settings) {
        const source = settings && typeof settings === 'object' ? settings : {};
        return normalizeOnnxVoiceAsset(source.onnxVoiceAsset);
    }

    function resolvePlaybackVoice(backend, settings) {
        const source = settings && typeof settings === 'object' ? settings : {};
        const preservedServerVoice = typeof source.voice === 'string' ? source.voice : '';
        if (backend === 'mediapipe') {
            return {
                kind: 'mediapipe-single',
                voiceId: mediaPipeVoiceFromSettings(source),
                preservedServerVoice,
            };
        }
        if (backend === 'onnx') {
            return {
                kind: 'onnx-fixed-asset',
                voiceAsset: onnxVoiceAssetFromSettings(source),
                preservedServerVoice,
            };
        }
        return {
            kind: 'fastapi-mix',
            voice: preservedServerVoice,
        };
    }

    const api = Object.freeze({
        DEFAULT_MEDIAPIPE_VOICE,
        /** @deprecated use DEFAULT_MEDIAPIPE_VOICE */
        DEFAULT_LOCAL_VOICE: DEFAULT_MEDIAPIPE_VOICE,
        MEDIAPIPE_VOICE_GROUPS,
        MEDIAPIPE_VOICE_IDS,
        voiceLanguage,
        groupServerVoices,
        mixedLanguageNote,
        ONNX_FIXED_VOICE_ASSET,
        ONNX_VOICE_ASSETS,
        LOCAL_VOICE_ID_RE,
        normalizeLocalVoiceId,
        isKnownMediaPipeVoice,
        populateMediaPipeVoiceSelect,
        normalizeOnnxVoiceAsset,
        isLocalBackend,
        weightedMixingSupported,
        localVoiceLimitationNote,
        mediaPipeVoiceFromSettings,
        onnxVoiceAssetFromSettings,
        resolvePlaybackVoice,
    });

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    globalThis.KokoroLocalVoiceMixing = api;
})();
