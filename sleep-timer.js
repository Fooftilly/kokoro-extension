/**
 * Sleep timer for the player (#204): ends listening after some minutes, or at
 * the end of the current sentence or chapter. It holds no audio state; the
 * player pauses in onExpire.
 */
export const SLEEP_AT = Object.freeze({ OFF: 'off', SENTENCE: 'sentence', CHAPTER: 'chapter' });

export function formatRemaining(milliseconds) {
    const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * @param {{ onExpire: () => void, onChange: (state: { mode: string, remaining: number|null }) => void }} hooks
 */
export function createSleepTimer({ onExpire, onChange }) {
    let mode = SLEEP_AT.OFF;
    let deadline = null;
    let interval = null;

    function report() {
        onChange({ mode, remaining: deadline === null ? null : deadline - Date.now() });
    }

    /**
     * @param {string} value a SLEEP_AT value, or a number of minutes
     * @param {number|null} until when those minutes end, if they began in another player
     */
    function set(value, until = null) {
        clearInterval(interval);
        interval = null;
        deadline = null;
        mode = value;
        const minutes = Number(value);
        if (minutes > 0) {
            // Compare with the clock: background tabs run intervals late.
            deadline = until ?? Date.now() + minutes * 60_000;
            interval = setInterval(() => {
                if (Date.now() >= deadline) expire();
                else report();
            }, 1000);
        }
        report();
    }

    function expire() {
        set(SLEEP_AT.OFF);
        onExpire();
    }

    return {
        set,
        cancel: () => set(SLEEP_AT.OFF),
        /** What to pass to set() of another timer that goes on with this one. */
        current: () => [mode, deadline],
        /** A sentence was played to its end. */
        sentenceEnded({ chapterEnded }) {
            if (mode === SLEEP_AT.SENTENCE || (mode === SLEEP_AT.CHAPTER && chapterEnded)) expire();
        },
    };
}
