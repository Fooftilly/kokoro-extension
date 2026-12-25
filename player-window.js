/**
 * Moves the player from a webpage to a window of its own (#207), so that it plays
 * on when the page is closed, and back into the page. The background script does the
 * work with windows and tabs, because in Firefox a frame in a webpage has no access
 * to these, nor to session storage.
 */

/** Both also stand in background.js, which cannot import this module. */
const SESSION_PARAMETER = 'windowSession';
const KEY_PREFIX = 'playerWindow:';
/** Set by content.js for a player that comes back into its page. */
const RETURNED_PARAMETER = 'returnedSession';

const parameter = (name) => new URLSearchParams(window.location.search).get(name);
let returnedId = parameter(RETURNED_PARAMETER);

/** The id of the session that this window was opened for, or null in a page. */
export function windowSessionId() {
    return parameter(SESSION_PARAMETER);
}

/** Take the session over; from here on it exists only in this window. */
async function takeWindowSession() {
    const key = KEY_PREFIX + windowSessionId();
    const { [key]: session } = await browser.storage.session.get(key);
    await browser.storage.session.remove(key);
    return session || null;
}

/**
 * A function that takes the session this player was opened to go on with, or null if
 * there is none. A player in a page takes it once: later readings there are new ones.
 */
export function movedSession() {
    if (windowSessionId()) return takeWindowSession;
    if (!returnedId) return null;
    const id = returnedId;
    returnedId = null;
    return () => browser.runtime.sendMessage({ action: 'TAKE_RETURNED_SESSION', id });
}

/** The text that this player was opened for, or null. */
export async function takeReading(id) {
    try {
        return await browser.runtime.sendMessage({ action: 'TAKE_READING', id });
    } catch (error) {
        console.warn('Cannot get the text to read', error);
        return null;
    }
}

/** The id of that text. Set by content.js. */
export function firstReadingId() {
    return parameter('reading');
}

/**
 * Open a window that goes on with this session. Without `success` it did not take
 * over: then the caller still has it.
 */
export function moveToWindow(session) {
    return browser.runtime.sendMessage({ action: 'MOVE_PLAYER_TO_WINDOW', session });
}

/** The same in the other direction. The `reason` can be 'gone' or 'busy'. */
export function moveToPage(session, source) {
    return browser.runtime.sendMessage({ action: 'MOVE_PLAYER_TO_PAGE', session, source });
}

/** Show the page of this reading. Resolves to where it is now, or to null. */
export function goToPage(source) {
    return browser.runtime.sendMessage({ action: 'GO_TO_SOURCE_PAGE', source });
}
