/**
 * Moves the player from a webpage to a window of its own (#207), so that it plays
 * on when the page is closed. The background script opens the window, because in
 * Firefox a frame in a webpage has no access to windows, tabs or session storage.
 */

/** Both also stand in background.js, which cannot import this module. */
const SESSION_PARAMETER = 'windowSession';
const KEY_PREFIX = 'playerWindow:';

/** The id of the session that this window was opened for, or null in a page. */
export function windowSessionId() {
    return new URLSearchParams(window.location.search).get(SESSION_PARAMETER);
}

/** Take the session over; from here on it exists only in this window. */
export async function takeWindowSession(id) {
    const key = KEY_PREFIX + id;
    const { [key]: session } = await browser.storage.session.get(key);
    await browser.storage.session.remove(key);
    return session || null;
}

/**
 * Open a window that goes on with this session. False if it did not take over:
 * then the caller still has it.
 */
export async function moveToWindow(session) {
    const result = await browser.runtime.sendMessage({ action: 'MOVE_PLAYER_TO_WINDOW', session });
    return result?.success === true;
}
