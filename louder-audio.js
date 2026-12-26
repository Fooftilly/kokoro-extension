/** Volume up to 200% (#416). An audio element ends at 100%, so the rest needs Web Audio. */

export const MAX_VOLUME = 2;

/**
 * Peaks above -3 dB are held there. The voices peak at -12 to -3 dB, so at 200% the limiter
 * works only on the loudest parts. The node also raises everything (its "makeup gain", fixed
 * by the Web Audio specification), and `level` takes that back.
 */
const LIMITER = Object.freeze({ threshold: -3, knee: 0, ratio: 20, attack: 0.002, release: 0.1 });
const MAKEUP_DB = 0.6 * -LIMITER.threshold * (1 - 1 / LIMITER.ratio);

export function normalizeVolume(value) {
    const volume = value === '' || value == null ? 1 : Number(value);
    return Number.isFinite(volume) ? Math.min(Math.max(volume, 0), MAX_VOLUME) : 1;
}

/** The nodes between the audio and the speakers. Exported for the browser check. */
export function createLimiter(context) {
    const gain = context.createGain();
    const limiter = context.createDynamicsCompressor();
    for (const [name, value] of Object.entries(LIMITER)) limiter[name].value = value;
    const level = context.createGain();
    level.gain.value = 10 ** (-MAKEUP_DB / 20);
    gain.connect(limiter).connect(level);
    return { gain, output: level };
}

/**
 * Sets the volume of an audio element. Up to 100% only the element does it, as if this did not
 * exist. Web Audio starts with the first higher volume; until it runs, and if it never does,
 * the element plays at 100%.
 */
export function createVolumeControl(audio, { AudioContext = globalThis.AudioContext } = {}) {
    let volume = 1;
    let context = null;
    let source = null; // once it exists, the element is heard only through the context
    let limiter = null;
    let isLimited = false;

    function route() {
        if (!source) return;
        limiter.gain.gain.value = Math.max(volume, 1);
        if (isLimited === volume > 1) return;
        isLimited = volume > 1;
        source.disconnect();
        source.connect(isLimited ? limiter.gain : context.destination);
    }

    function connect() {
        // A context that may not start yet would make the element silent.
        if (source || volume <= 1 || context.state !== 'running') return;
        limiter = createLimiter(context);
        limiter.output.connect(context.destination);
        source = context.createMediaElementSource(audio);
        source.connect(context.destination);
        route();
    }

    function start() {
        if (!AudioContext || (!source && volume <= 1)) return;
        try {
            if (!context) {
                context = new AudioContext();
                context.addEventListener('statechange', connect);
            }
            // The browser can refuse this before the first click. The next "play" asks again.
            if (context.state !== 'running') context.resume().catch(() => {});
            connect();
        } catch (error) {
            console.warn('Volume above 100% is not available', error);
        }
    }

    audio.addEventListener('play', start);

    return {
        get volume() { return volume; },
        set(value) {
            volume = normalizeVolume(value);
            audio.volume = Math.min(volume, 1);
            start();
            route();
        },
        /** For an element that is not played again. */
        close() {
            audio.removeEventListener('play', start);
            void context?.close().catch(() => {});
        },
    };
}
