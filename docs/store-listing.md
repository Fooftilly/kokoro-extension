# Store listing links (#211)

The build writes `homepage` from `package.json` into both manifests as
`homepage_url`. This is the add-on's project page, not the browser's homepage.

The build does not change the store dashboards. The maintainer sets these fields
by hand:

| Store | Field | Value |
| --- | --- | --- |
| Chrome Web Store | Homepage URL | https://github.com/Fooftilly/kokoro-extension |
| Chrome Web Store | Support URL | https://github.com/Fooftilly/kokoro-extension/issues |
| Firefox Add-ons (AMO) | Homepage | https://github.com/Fooftilly/kokoro-extension |
| Firefox Add-ons (AMO) | Support website | https://github.com/Fooftilly/kokoro-extension/issues |
