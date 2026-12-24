# Release checklist

A release is accepted when every step below is done and the table at the end has a line for each store (#216). Only the maintainer can do the steps in a store dashboard.

## Before sending

1. Set `version` in `package.json`. The manifests and file names follow it.
2. Run `npm ci` and `npm run package` in a clean checkout of the commit to release.
3. Run `node scripts/verify-store-packages.mjs`. Both ZIP files must hold exactly the built files, in this version.
4. Run `npx web-ext lint --source-dir dist/firefox`. Mozilla refuses an add-on with errors. The 18 warnings of version 1.4.0 are about `eval` and `innerHTML`, mostly in packaged libraries.
5. CI must be green on that commit. It repeats steps 2 to 4 and compares permissions, hosts and content security policy with a fixed list. A new permission needs a reason in the pull request that adds it.
6. Compare the store pages with `PrivacyPolicy.md` and `docs/store-listing.md`.

## Sending

| Store | File |
| --- | --- |
| Chrome Web Store | `dist/package/kokoro-extension-chrome-<version>.zip` |
| Firefox Add-ons (AMO) | `dist/package/kokoro-extension-firefox-<version>.zip` |

If AMO asks for the source code, `node build.js --source` makes `dist/source-zip/kokoro-extension-source.zip`.

## After the review

Keep the build of the released commit in `dist/`, download the file that each store hands out, and run:

```bash
node scripts/verify-store-packages.mjs --signed chrome <file.crx>
node scripts/verify-store-packages.mjs --signed firefox <file.xpi>
```

This shows that the store hands out the files that were built, and that the file has a signature. If the signature is valid is checked by the browser: install the extension from the store in a clean profile, and speak a sentence with each voice backend.

Then add a line here, with a link to the run of CI for the commit.

| Version | Store | Commit and CI run | Accepted on | Signed file checked |
| --- | --- | --- | --- | --- |
| none yet | | | | |

Until a version has its lines, the extension says that store signing was not measured (`store-signing-disclosure.js`). Do not change that text without them.
