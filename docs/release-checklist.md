# Release checklist

A release is accepted when every step below is done and the table at the end has a line for each store (#216). Only the maintainer can do the steps in a store dashboard.

## Before sending

1. Set `version` in `package.json`. The manifests and file names follow it.
2. In a clean checkout of the commit to release, run `npm ci`, `npm test` and `node build.js --package --source --skip-tests`. This one command makes both packages and the source code. Do not run `build.js` again until the release is done: it empties `dist/` first.
3. Run `node scripts/verify-store-packages.mjs`. Both ZIP files must hold exactly the built files, in this version.
4. Run `npx web-ext lint --source-dir dist/firefox`. Mozilla refuses an add-on with errors. The 13 warnings are about `eval` and `innerHTML`, mostly in packaged libraries.
5. CI must be green on that commit. It repeats steps 2 to 4 and compares permissions, hosts and content security policy with a fixed list. A new permission needs a reason in the pull request that adds it.
6. Compare the store pages with `PrivacyPolicy.md` and `docs/store-listing.md`.

## Sending

| Store | File |
| --- | --- |
| Chrome Web Store | `dist/package/kokoro-extension-chrome-<version>.zip` |
| Firefox Add-ons (AMO) | `dist/package/kokoro-extension-firefox-<version>.zip` |

If AMO asks for the source code, send `dist/source-zip/kokoro-extension-source.zip` from step 2.

`epub.min.js` is not one of the files that epub.js publishes, so a reviewer cannot compare it with one. Paste this into the notes for the reviewer:

> `epub.min.js` is made with esbuild from the unmodified source files of the npm package epubjs 0.3.93, by `scripts/bundle-epubjs.js` in the source code. The page viewer, locations, offline storage and xmldom are left out, because the extension does not use them. To make the same file, run `npm ci` and `node build.js --skip-tests`, and compare `dist/firefox/epub.min.js`.

## After the review

With the build of the released commit still in `dist/`, download the file that each store hands out, and run:

```bash
node scripts/verify-store-packages.mjs --signed chrome <file.crx>
node scripts/verify-store-packages.mjs --signed firefox <file.xpi>
```

This shows that the store hands out the files that were built, and that the file has a signature. The script knows the files and manifest fields that the stores add. It was written without a real file from a store, so if it names something else, find out what it is before you accept the release, and then add it to the script. If the signature is valid is checked by the browser: install the extension from the store in a clean profile, and speak a sentence with each voice backend.

Then add a line here, with a link to the run of CI for the commit.

| Version | Store | Commit and CI run | Accepted on | Signed file checked |
| --- | --- | --- | --- | --- |
| none yet | | | | |

Until a version has its lines, the extension says that store signing was not measured (`store-signing-disclosure.js`). Do not change that text without them.
