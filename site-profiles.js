// Settings that apply to one website (#205). A profile belongs to an exact
// origin (scheme, host and port), so at most one can match a page.
// Classic script for the background + popup, and CommonJS for Jest. No I/O.
(function () {
    'use strict';

    /** Kept in storage.local: a list of visited sites is not synced. */
    const STORAGE_KEY = 'siteProfiles';

    /**
     * The TTS backend and server address are left out on purpose: a website
     * must never decide whether text leaves the device.
     */
    const PROFILE_KEYS = Object.freeze([
        'voice', 'mediaPipeVoice', 'onnxVoiceAsset', 'defaultSpeed', 'defaultVolume',
        'normalizationOptions', 'autoScroll', 'highlightOnPage', 'skipRules',
    ]);
    /** The ones that the player reads itself; the others select the audio. */
    const PLAYER_KEYS = Object.freeze([
        'defaultSpeed', 'defaultVolume', 'autoScroll', 'highlightOnPage', 'skipRules',
    ]);

    /** Origin of a web page, or null for browser, extension and file pages. */
    function siteForUrl(url) {
        try {
            const { protocol, origin } = new URL(url);
            return protocol === 'https:' || protocol === 'http:' ? origin : null;
        } catch {
            return null;
        }
    }

    function pick(settings, keys) {
        return Object.fromEntries(keys
            .filter((key) => settings?.[key] !== undefined && settings[key] !== null)
            .map((key) => [key, settings[key]]));
    }

    function getProfile(profiles, site) {
        return site && profiles && Object.hasOwn(profiles, site) ? profiles[site] : null;
    }

    /** What the profile of this page changes. Empty when none is in use. */
    function settingsForUrl(profiles, url) {
        const profile = getProfile(profiles, siteForUrl(url));
        return profile?.enabled === true ? pick(profile.settings, PROFILE_KEYS) : {};
    }

    /** Separate what belongs in a profile from what is always general. */
    function splitSettings(settings) {
        const profile = pick(settings, PROFILE_KEYS);
        const general = Object.fromEntries(Object.entries(settings)
            .filter(([key]) => !PROFILE_KEYS.includes(key)));
        return { profile, general };
    }

    const api = Object.freeze({
        STORAGE_KEY,
        PROFILE_KEYS,
        siteForUrl,
        getProfile,
        settingsForUrl,
        playerSettings: (settings) => pick(settings, PLAYER_KEYS),
        splitSettings,
    });

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    globalThis.KokoroSiteProfiles = api;
})();
