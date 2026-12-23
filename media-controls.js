/**
 * System media controls (#204): media keys, headset buttons and the browser's
 * or operating system's media panel. Does nothing where the browser has no
 * Media Session API.
 */

/** @param {Record<string, () => void>} actions by MediaSession action name */
export function createMediaControls(actions) {
    const session = globalThis.navigator?.mediaSession;
    if (!session) return { setTitle() {}, setPaused() {} };
    for (const [action, handler] of Object.entries(actions)) {
        try {
            session.setActionHandler(action, handler);
        } catch {
            // This browser does not know the action; the others still work.
        }
    }
    return {
        setTitle(title) {
            if (typeof globalThis.MediaMetadata !== 'function') return;
            session.metadata = new globalThis.MediaMetadata({ title, artist: 'Kokoro TTS' });
        },
        setPaused(paused) {
            session.playbackState = paused ? 'paused' : 'playing';
        },
    };
}
