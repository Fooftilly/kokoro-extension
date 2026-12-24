# Mutation testing

`npm run mutation` runs [StrykerJS](https://stryker-mutator.io/docs/stryker-js/introduction/) (#225). It makes one small change at a time in the audio code, such as `<` to `<=`, and runs the Jest tests that reach it. A change that no test notices ("survived") can point to a missing assertion.

- **Files:** `mutate` in `stryker.config.mjs`. The list is short on purpose.
- **Report:** `reports/mutation/mutation.html` for people, `mutation.json` for tools. Both are ignored by Git.
- **One file:** `npx stryker run --mutate pcm-wav.js`
- **CI:** the **Mutation testing** workflow runs every Monday and by hand from the Actions tab. It uploads the report and never fails because of a surviving change. `scripts/verify-mutation-report.mjs` fails it if a known harmful change (any sample rate except 24 kHz) is not noticed.
- No server and no model are needed.

Stryker measures coverage only in its own Jest environments. `scripts/prepare-mutation-tests.mjs` selects them in Stryker's temporary copy, so the tests themselves stay as they are.

Stryker 10 needs Node 22 and Babel 8. This repository supports Node 20 and stays on Babel 7 (#51), so Stryker is pinned to 9.6.1.

## Baseline (2026-12-23)

Share of the changes that the tests notice. "Before" is without the tests that were added together with this check.

| File | Changes | Before | Now |
| --- | ---: | ---: | ---: |
| `audio-manager.js` | 732 | 55% | 71% |
| `pcm-wav.js` | 126 | 81% | 98% |
| `server-audio-playback-start.js` | 52 | 54% | 79% |

There is no required score. A few results can differ between runs, because some changes are noticed only by a time limit.

## Changes that survive for a reason

These have no effect that a test could see, or none that matters:

- **Repeated safety checks.** `audio-manager.js` checks for a cancelled request before and after each step, and guards idle release, pinned clips and prefetch in more than one place. Removing one check leaves another that catches the same case.
- **Repeated calls that do nothing.** Releasing a download twice, removing a listener twice, or clearing a timer that does not exist.
- **Limits that allow the same values**, such as `clamped < 0` and `clamped <= 0` for the sample 0.
- **Message texts** of errors that only developers see.
- **The fallback without `crypto.randomUUID`**, which every supported browser has.
