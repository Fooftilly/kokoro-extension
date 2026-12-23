const SiteProfiles = require('../site-profiles.js');

describe('site profiles (#205)', () => {
    test.each([
        ['https://example.com/a?token=1#x', 'https://example.com'],
        ['https://EXAMPLE.com:443/', 'https://example.com'],
        ['http://localhost:3000/', 'http://localhost:3000'],
        ['http://[::1]:8080/', 'http://[::1]:8080'],
        ['about:blank', null], ['chrome://extensions', null], ['file:///home/a.html', null],
        ['moz-extension://abc/reader.html', null], ['blob:https://example.com/1', null],
        ['not a url', null], ['', null], [undefined, null],
    ])('the site of %s is %s', (url, site) => {
        expect(SiteProfiles.siteForUrl(url)).toBe(site);
    });

    test('only stored, known settings are returned', () => {
        const profiles = { 'https://a.test': { enabled: true, settings: { voice: 'x', other: 1 } } };
        expect(SiteProfiles.settingsForUrl(profiles, 'https://a.test/')).toEqual({ voice: 'x' });
        expect(SiteProfiles.settingsForUrl({ 'https://a.test': { enabled: true } }, 'https://a.test/'))
            .toEqual({});
        expect(SiteProfiles.settingsForUrl(undefined, 'https://a.test/')).toEqual({});
    });
});
