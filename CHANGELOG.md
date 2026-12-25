# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.5.0] - 2026-12-25

### Speech on this device

- **New:** Two voice engines that run in the browser, next to the Kokoro server: **MediaPipe** and **ONNX**. The text does not leave the device, and there is no silent fallback to the server. The **Test TTS backends** page downloads, checks, compares and removes the models.
- **New:** The ONNX voice reads English with a pronunciation dictionary that you download once. It reads numbers, amounts, times, symbols and regular word forms, and spells names that it does not know.
- **New:** The toolbar icon and the player show which engine is in use and if it is ready.
- A sentence that the ONNX voice can't read is left out with a notice, and reading goes on. In a private window, the player says why the voices on this device don't work there ([#334](https://github.com/Fooftilly/kokoro-extension/issues/334), [#336](https://github.com/Fooftilly/kokoro-extension/issues/336)).

### Document reader

- **New:** Opens Word (DOCX), PDF with text, TXT, Markdown and HTML files, not only EPUB. PDF pages with two columns, running headers and words that are split at a line end are recognized ([#198](https://github.com/Fooftilly/kokoro-extension/issues/198)).
- **New:** Goes on where you stopped, and keeps bookmarks ([#196](https://github.com/Fooftilly/kokoro-extension/issues/196)).
- **New:** A reading list and queue for web articles ([#201](https://github.com/Fooftilly/kokoro-extension/issues/201)), and reading of pasted text ([#202](https://github.com/Fooftilly/kokoro-extension/issues/202)).
- **New:** Optional continuous reading from chapter to chapter. It also passes chapters without text ([#351](https://github.com/Fooftilly/kokoro-extension/issues/351)).
- **Fixed:** EPUB chapters are read in full, also text outside of paragraphs, and tables ([#348](https://github.com/Fooftilly/kokoro-extension/issues/348)). Metadata at the top of a Markdown file is left out ([#344](https://github.com/Fooftilly/kokoro-extension/issues/344)).

### Player

- **New:** Moves to a window of its own, which plays on when the page is closed, and back into the page. Only one player speaks at a time ([#207](https://github.com/Fooftilly/kokoro-extension/issues/207)).
- **New:** Saves a sentence, a chapter, an article or an entire document as audio ([#197](https://github.com/Fooftilly/kokoro-extension/issues/197)).
- **New:** Server audio starts while it still arrives ([#209](https://github.com/Fooftilly/kokoro-extension/issues/209)).
- **New:** Sleep timer, media keys and the system's media panel ([#204](https://github.com/Fooftilly/kokoro-extension/issues/204)).
- **New:** Optional highlight of the spoken sentence on the webpage ([#199](https://github.com/Fooftilly/kokoro-extension/issues/199)).
- **New:** Can skip citations, reference lists, links, code and navigation ([#203](https://github.com/Fooftilly/kokoro-extension/issues/203)).
- **Fixed:** Retry goes on with the sentence that failed ([#335](https://github.com/Fooftilly/kokoro-extension/issues/335)). Speed and volume set in the player stay for the next chapter or article of the reading list ([#350](https://github.com/Fooftilly/kokoro-extension/issues/350)).
- **Changed:** The text of a webpage reading waits in the browser's memory until the player that was opened for it takes it over ([#363](https://github.com/Fooftilly/kokoro-extension/pull/363)).

### Settings

- **New:** Pronunciation dictionary with import and export, in its own tab of the popup ([#200](https://github.com/Fooftilly/kokoro-extension/issues/200)), voice presets and voice preview ([#206](https://github.com/Fooftilly/kokoro-extension/issues/206)), and settings per website ([#205](https://github.com/Fooftilly/kokoro-extension/issues/205)).
- **New:** A list of shortcuts in the popup, and an About tab with links to the project and support ([#194](https://github.com/Fooftilly/kokoro-extension/issues/194), [#211](https://github.com/Fooftilly/kokoro-extension/issues/211)).

### Text of webpages and normalization

- **Fixed:** Articles keep sections that are linked by number, further paragraphs of list items, and pages that are only a list ([#343](https://github.com/Fooftilly/kokoro-extension/issues/343), [#347](https://github.com/Fooftilly/kokoro-extension/issues/347), [#357](https://github.com/Fooftilly/kokoro-extension/issues/357)).
- **Fixed:** The pronoun "I", fractions, phone numbers, amounts such as "5 €" and "$2.5m", units, and abbreviations are read as what they are ([#341](https://github.com/Fooftilly/kokoro-extension/issues/341), [#346](https://github.com/Fooftilly/kokoro-extension/issues/346), [#349](https://github.com/Fooftilly/kokoro-extension/issues/349), [#352](https://github.com/Fooftilly/kokoro-extension/issues/352)-[#356](https://github.com/Fooftilly/kokoro-extension/issues/356)).
- **Fixed:** Sentences in non-Latin scripts are no longer dropped ([#250](https://github.com/Fooftilly/kokoro-extension/issues/250)).
- **Fixed:** Downloads keep letters of every script in the file name, and work for reserved names such as "Con" ([#265](https://github.com/Fooftilly/kokoro-extension/issues/265), [#345](https://github.com/Fooftilly/kokoro-extension/issues/345)).

### Compatibility and permissions

- Browser targets are the same as in 1.4.0 (Firefox **142.0** or newer), and there are no new permissions. A server on another computer still needs your permission, and so does the download of voice data from `huggingface.co` and `raw.githubusercontent.com`.
- The Content Security Policy of the extension's pages now also has `'wasm-unsafe-eval'`, which the voice engines on this device need. Code from the internet is still not allowed.
- No telemetry added. The MediaPipe library would send usage data to Google; the extension blocks that.
- The privacy policy now describes the voice engines on this device and their downloads.

## [1.4.0] - 2026-09-26

### Reliability / API

- **New:** Clearer popup connection and voice-list error handling for Kokoro-FastAPI endpoints ([#4](https://github.com/Fooftilly/kokoro-extension/issues/4), [#22](https://github.com/Fooftilly/kokoro-extension/pull/22)).
- **Fixed:** Voice lists returned as objects (not plain strings) now normalize correctly in the popup mixer ([#6](https://github.com/Fooftilly/kokoro-extension/issues/6), [#22](https://github.com/Fooftilly/kokoro-extension/pull/22)).

### Text normalization

- **Fixed:** Possessive `'s` (for example `Perseverance's`, including proper names, Unicode bases, and initialisms) is preserved instead of being mis-expanded to `is`; normal contractions such as `it's` / `that's` still expand as before ([#7](https://github.com/Fooftilly/kokoro-extension/issues/7), [#23](https://github.com/Fooftilly/kokoro-extension/pull/23)).
- **Fixed:** Plural initialisms (for example `APIs`, `URLs`) keep a natural plural form instead of incorrect expansions ([#8](https://github.com/Fooftilly/kokoro-extension/issues/8), [#23](https://github.com/Fooftilly/kokoro-extension/pull/23)).

### Player UX

- **New:** Floating TTS player can be dragged within the viewport; position persists and is clamped on-screen ([#5](https://github.com/Fooftilly/kokoro-extension/issues/5), [#25](https://github.com/Fooftilly/kokoro-extension/pull/25)).
- **New:** Collapsible compact chrome (including full → floating) without stopping playback; **Close** still tears down the player and ends audio ([#5](https://github.com/Fooftilly/kokoro-extension/issues/5), [#25](https://github.com/Fooftilly/kokoro-extension/pull/25)).
- **Security-reliability:** Overlay `postMessage` handling hardened to the extension origin and iframe `event.source` ([#25](https://github.com/Fooftilly/kokoro-extension/pull/25)).

### Documentation

- **New:** README Stage 4 overlay docs and floating / dragged / collapsed showcase screenshots ([#26](https://github.com/Fooftilly/kokoro-extension/pull/26)).

### Compatibility

- Targets unchanged: Chrome and Firefox Manifest V3.
- Default host permissions remain `http://127.0.0.1/*` and `http://localhost/*`; optional `*://*/*` still requested at runtime for remote/LAN APIs.
- No telemetry added.

### Security / reliability notes

- No permission or host-permission broadening in this release.
- Extension-page CSP remains `script-src 'self'; object-src 'self'`.

## [1.3.1] - prior

Previous shipped store version (Chrome Web Store / AMO). See git history for earlier changes.
