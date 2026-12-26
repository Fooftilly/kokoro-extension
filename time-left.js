/** How long the rest of a text takes to read (#414). */

const TYPICAL_CHARACTERS_PER_SECOND = 15;
/** The typical pace counts as this much text, so that the first sentences don't make the time jump. */
const TYPICAL_CHARACTERS = 200;

/** The pace of a voice, from the sentences it has read. */
export function createReadingPace() {
    let voice = null;
    let characters;
    let seconds;
    const forget = () => {
        characters = TYPICAL_CHARACTERS;
        seconds = TYPICAL_CHARACTERS / TYPICAL_CHARACTERS_PER_SECOND;
    };
    forget();
    return {
        /** Another voice starts again with the typical pace. */
        useVoice(name) {
            if (name === voice) return;
            voice = name;
            forget();
        },
        /** @param {number} duration seconds of audio at normal speed */
        add(text, duration) {
            if (!text || !(duration > 0 && duration < Infinity)) return;
            characters += text.length;
            seconds += duration;
        },
        /** Seconds for this many characters at a speed. */
        secondsFor(count, speed) {
            return count * seconds / characters / (speed > 0 ? speed : 1);
        },
    };
}

/** Rounded, because it is an estimate: "about 12 min left". */
export function describeTimeLeft(seconds) {
    if (seconds < 50) return 'less than 1 min left';
    const minutes = Math.max(1, Math.round(seconds / 60));
    if (minutes < 60) return `about ${minutes} min left`;
    const rounded = Math.round(minutes / 5) * 5;
    const rest = rounded % 60;
    return `about ${Math.floor(rounded / 60)} h${rest ? ` ${rest} min` : ''} left`;
}
