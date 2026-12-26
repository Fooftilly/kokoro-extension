// Plays a short voice sample in the popup (#206), apart from the page player.
// Classic script for the popup + CommonJS for Jest.
(function () {
    'use strict';

    const MAX_CACHED_CLIPS = 4;

    /**
     * Only the newest request can play. Older ones are aborted, and their audio
     * is released if it still arrives.
     *
     * @param {object} deps
     * @param {() => Promise<{ text: string, settings: object, speed: number, volume: number }>} deps.prepare
     * @param {(text: string, settings: object, signal: AbortSignal) =>
     *     Promise<{ url: string, release: () => void }>} deps.synthesize
     * @param {(url: string) => HTMLAudioElement} deps.createAudio
     * @param {(audio: HTMLAudioElement, volume: number) => { close: () => void }} deps.setVolume
     * @param {(state: 'idle'|'loading'|'playing'|'error', message?: string) => void} deps.onState
     */
    function createVoicePreview({ prepare, synthesize, createAudio, setVolume, onState }) {
        const clips = new Map(); // oldest first
        let current = null;

        function remember(key, clip) {
            clips.delete(key);
            clips.set(key, clip);
            if (clips.size <= MAX_CACHED_CLIPS) return;
            const [oldestKey, oldest] = clips.entries().next().value;
            clips.delete(oldestKey);
            oldest.release();
        }

        async function loadClip(run, text, settings) {
            const key = JSON.stringify([text, settings]);
            const clip = clips.get(key) ||
                await synthesize(text, settings, run.controller.signal);
            if (run !== current) {
                if (!clips.has(key)) clip.release();
                return null;
            }
            remember(key, clip);
            return clip;
        }

        function finish(run, state, message) {
            if (run !== current) return;
            current = null;
            run.volume?.close();
            onState(state, message);
        }

        function stop() {
            if (!current) return;
            const run = current;
            current = null;
            run.controller.abort();
            if (run.audio) run.audio.pause();
            run.volume?.close();
            onState('idle');
        }

        async function play() {
            stop();
            const run = { controller: new AbortController(), audio: null, volume: null };
            current = run;
            onState('loading');
            try {
                const { text, settings, speed, volume } = await prepare();
                if (run !== current) return;
                const clip = await loadClip(run, text, settings);
                if (!clip) return;
                const audio = createAudio(clip.url);
                run.audio = audio;
                audio.playbackRate = speed;
                run.volume = setVolume(audio, volume);
                audio.addEventListener('ended', () => finish(run, 'idle'));
                audio.addEventListener('error', () => finish(
                    run, 'error', 'The browser could not play this audio.'));
                await audio.play();
                if (run === current) onState('playing');
            } catch (error) {
                finish(run, 'error', String(error?.message || error));
            }
        }

        function dispose() {
            stop();
            for (const clip of clips.values()) clip.release();
            clips.clear();
        }

        return { play, stop, dispose, isActive: () => current !== null };
    }

    const api = Object.freeze({ MAX_CACHED_CLIPS, createVoicePreview });
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    globalThis.KokoroVoicePreview = api;
})();
