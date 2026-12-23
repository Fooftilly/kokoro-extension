// Saved voice presets (#206): a name, the backend, its voice and a speed.
// Classic script for the popup + CommonJS for Jest. No network or storage I/O.
(function () {
    'use strict';

    const MAX_PRESETS = 30;
    const MAX_NAME_LEN = 60;
    const MAX_VOICE_LEN = 1000;
    const BACKEND_LABELS = Object.freeze({
        fastapi: 'Kokoro server',
        mediapipe: 'MediaPipe',
        onnx: 'ONNX',
    });

    function newPresetId() {
        return 'v_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    }

    function cleanName(name) {
        return typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
    }

    /** Never swaps an unusable voice for a default one, as the settings do. */
    function isUsableVoice(backend, voice) {
        if (typeof voice !== 'string' || !voice || voice.length > MAX_VOICE_LEN) return false;
        const LocalVoice = globalThis.KokoroLocalVoiceMixing;
        if (backend === 'mediapipe') return LocalVoice.LOCAL_VOICE_ID_RE.test(voice);
        if (backend === 'onnx') return LocalVoice.ONNX_VOICE_ASSETS.includes(voice);
        return backend === 'fastapi';
    }

    function normalizeStored(stored) {
        if (!Array.isArray(stored)) return [];
        return stored.filter((preset) => preset && typeof preset.id === 'string' &&
            typeof preset.speed === 'string' &&
            cleanName(preset.name) && isUsableVoice(preset.backend, preset.voice)
        ).slice(0, MAX_PRESETS);
    }

    function nameError(presets, name, ownId) {
        if (!name) return 'Give the preset a name.';
        if (name.length > MAX_NAME_LEN) {
            return 'Use a name of at most ' + MAX_NAME_LEN + ' characters.';
        }
        const taken = presets.some((preset) => preset.id !== ownId &&
            preset.name.toLowerCase() === name.toLowerCase());
        return taken ? 'Another preset already has this name.' : null;
    }

    /** @returns {{ ok: true, presets: object[] } | { ok: false, error: string }} */
    function addPreset(presets, { name, backend, voice, speed }) {
        const cleaned = cleanName(name);
        const error = nameError(presets, cleaned);
        if (error) return { ok: false, error };
        if (!isUsableVoice(backend, voice)) {
            return { ok: false, error: 'Select a voice before you save a preset.' };
        }
        if (presets.length >= MAX_PRESETS) {
            return { ok: false, error: 'You can save up to ' + MAX_PRESETS + ' presets.' };
        }
        const preset = { id: newPresetId(), name: cleaned, backend, voice, speed };
        return { ok: true, presets: [...presets, preset] };
    }

    function renamePreset(presets, id, name) {
        const cleaned = cleanName(name);
        const error = nameError(presets, cleaned, id);
        if (error) return { ok: false, error };
        return {
            ok: true,
            presets: presets.map((preset) => (
                preset.id === id ? { ...preset, name: cleaned } : preset)),
        };
    }

    function removePreset(presets, id) {
        return { ok: true, presets: presets.filter((preset) => preset.id !== id) };
    }

    const api = Object.freeze({
        MAX_PRESETS,
        MAX_NAME_LEN,
        BACKEND_LABELS,
        normalizeStored,
        addPreset,
        renamePreset,
        removePreset,
    });

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    globalThis.KokoroVoicePresets = api;
})();
