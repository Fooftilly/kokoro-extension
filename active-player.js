/**
 * One active player at a time (#207): in a webpage, in the document reader, or in a
 * window of its own. A player that starts tells the background script, which pauses the
 * one before it and remembers the new one. That one gets the shortcuts, also while it
 * is paused. The background addresses it by tab and frame: in Firefox a frame in a
 * webpage does not hear what is sent to the whole extension.
 */

/**
 * @param {() => void} onReplaced another player has started
 * @param {(command: string) => boolean} onCommand false if this player cannot do that
 */
export function createActivePlayer({ onReplaced, onCommand }) {
    let isActive = false;

    browser.runtime.onMessage.addListener((message) => {
        if (message?.action === 'PLAYER_REPLACED') {
            isActive = false;
            onReplaced();
        }
        if (message?.action === 'PLAYER_COMMAND') {
            return Promise.resolve(isActive && Date.now() < message.expiresAt &&
                onCommand(message.command));
        }
        return undefined;
    });

    return {
        isActive: () => isActive,
        async start() {
            if (isActive) return;
            isActive = true;
            try {
                await browser.runtime.sendMessage({ action: 'PLAYER_STARTED' });
            } catch (error) {
                isActive = false; // try again at the next start
                console.warn('Cannot pause other players', error);
            }
        },
        stop() { isActive = false; },
    };
}
