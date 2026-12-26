# Kokoro TTS Extension

Browser extension (**Chrome** & **Firefox**) that sends selected text or full articles to a [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) endpoint for high-quality text-to-speech. Supports streaming playback in the page overlay or downloading the generated audio file, plus a Document reader.

<p align="center">
  <a href="https://chromewebstore.google.com/detail/kokoro-tts-sender/befhghjhbjpjnbamdginljoiaafoclmf">
    <img src="assets/chrome-badge.png" width="206" alt="Chrome Web Store" />
  </a>
  <a href="https://addons.mozilla.org/en-US/firefox/addon/kokoro-tts-sender/">
    <img src="assets/firefox-badge.png" width="172" alt="Firefox Add-ons" />
  </a>
</p>

## Showcase

### Settings & voice mixer

Configure the API endpoint, mix voices with weights, and control speed/volume from the popup.

<p align="center">
  <img src="assets/screenshots/popup.png" width="350" alt="Popup Settings" />
</p>

### Overlay experience

Read highlighted text or a whole article with an in-page overlay and playback controls. The compact floating player can be **dragged** and **collapsed** without stopping playback.

<p align="center">
  <img src="assets/screenshots/overlay_large.png" width="800" alt="Large Overlay" />
</p>

<p align="center">
  <img src="assets/screenshots/overlay_floating.png" width="800" alt="Floating overlay default position" />
</p>

<p align="center">
  <img src="assets/screenshots/overlay_dragged.png" width="800" alt="Floating overlay after drag" />
  &nbsp;
  <img src="assets/screenshots/overlay_collapsed.png" width="800" alt="Floating overlay collapsed" />
</p>

## Features

Verified against the current source (not aspirational):

- **Kokoro-FastAPI TTS** — speech generation via the OpenAI-compatible `/v1/audio/speech` API on a **user-configured** endpoint (default `http://127.0.0.1:8880/v1/`; localhost, LAN, or remote). An optional **API key** can be stored with the URL and is sent to the server as a `Bearer` token; leave it empty for keyless servers. A key requires **HTTPS** on non-loopback hosts — Save refuses a plain-HTTP address while a key is set, and requests over plain HTTP to a remote machine never carry it. The key goes only to the saved server, so a player that was opened with another server does not send it there.
- **Chrome & Firefox (MV3)** — separate builds under `dist/chrome` and `dist/firefox`.
- **Selection or whole article** — context menus “Send to Kokoro TTS” (selection) and “Read Article with Kokoro TTS” (Readability-based article extract).
- **Stream or download** — stream audio into the overlay player, or download a file. Server audio starts while the sentence still arrives; if the browser or the server's format does not allow that, it starts once the sentence is complete.
- **Voice mixer** — search voices from the API, listed by language and with the quality grade that the server gives them, and blend multiple voices with weights.
- **Voice presets and preview** — hear a short sample of the selected voice in the popup, and save up to 30 named voices with their backend and speed.
- **Text normalization** (toggleable) — contractions, transliteration of non-Latin scripts, dates/numbers, units, URLs, emails, phones, and related pronunciation prep in `text-processor.js`. For Spanish, French, Italian and Portuguese voices: numbers, amounts, dates, times and common units (`other-language-numbers.js`).
- **Pronunciation dictionary** — in the popup's **Pronunciation** tab, choose how a word or phrase is spoken. Rules can match whole words only and upper or lower case, can be turned off, and can be exported and imported as JSON (up to 200 rules). They match straight and curly quotes alike, and are saved with the browser's synced settings.
- **Site profiles** — a website can have its own voice, speed, volume, normalization, scrolling, highlighting and skip choices. Profiles match the exact address (scheme, host and port), stay in this browser, and never change the backend or server.
- **Skip when reading** (off by default) — leave out citations and footnotes, reference lists, web addresses on their own, code in Markdown and HTML files, navigation, and the running headers, footers and page numbers of PDF files. The text stays visible, and one click in the player reads it after all.
- **Overlay playback** — play/pause, previous/next sentence, speed & volume (up to 200% for quiet voices); in-player **Space** play/pause and **Left/Right** (or `,` / `.`) prev/next when the player is focused; optional auto-scroll on the origin page with a “comfort zone” to reduce jumpiness. Compact mode is **draggable** with a persisted, viewport-clamped position, and **collapsible** (including full→floating) without stopping audio; Close still tears down the player. The player shows which backend is speaking (Server / MediaPipe / ONNX).
- **Floating mic button** — optional on-page control (can be disabled in settings).
- **Document reader** — open EPUB, DOCX, PDF (text-based), TXT, Markdown, or HTML from the popup; optional EPUB autoplay and continuous chapter playback.
- **Reading position and bookmarks** — when you open a document again, the reader offers to go on at the sentence where you stopped. **Add bookmark** saves the current sentence. Positions (for the last 24 documents) and bookmarks (up to 40 for each document) stay in this browser, without the text, and can be cleared in the reader.
- **Reading list** — keep copies of web articles from the popup or the page's context menu, and play them one after another in the reader. Only the text is kept, in this browser (up to 50 articles). A copy does not change when the page does.
- **Word highlighting** — **Highlight each word** (off by default) also marks the word that is spoken, and with **Highlight on page** on the webpage too. It works with MediaPipe, and with a Kokoro server that gives word times (`/dev/captioned_speech`), but not with ONNX, and not for Japanese and Chinese.
- **Pasted text** — **Read Pasted Text** in the popup reads up to 200,000 characters that you paste or type. The text is not saved in the browser.
- **Themes** — light/dark toggle in the popup.
- **Keyboard shortcuts** — browser commands: Alt+A read article, Alt+, / Alt+. previous/next sentence, Alt+W close overlay; Firefox also suggests Alt+M for Open Document. Chrome does not assign a default Open Document shortcut (manifest limit of four suggested keys) — set one at `chrome://extensions/shortcuts`, or in Firefox via Add-ons → Manage extension shortcuts, or use the popup **Open Document** button. Overlay Space / Left / Right (or `,` / `.`) are in-player keys on both browsers and do not use those extension-command slots.
- **Media keys and sleep timer** — media keys and the system media panel control the player where the browser supports them. The sleep timer pauses after 5 to 60 minutes, or at the end of the sentence or chapter. The player estimates the time left from the pace of the voice and the speed.
- **Player window** — the ⧉ button moves the player from a webpage to a small window of its own, which plays on when you close the page. There, ↗ (**Go to page**) shows the page again, and opens it if you have closed it; ⧉ moves the player back into the page. Without the window, the player stays in the page as before.
- **One voice at a time** — starting a reading pauses the one that was playing, whether in another page, the reader or the player window. The shortcuts for the next and previous sentence go to the reading that started last, from any tab.
- **Pauses** — in the popup, choose a short or long pause after each paragraph and heading. Off by default. A saved WAV file has the same pauses.
- **Save audio** — **Save** in the player saves the current sentence, the chapter, the article or the entire document. With every engine you choose between one WAV file and one small Opus file; the Kokoro server can also give one MP3 file for each sentence. 30 minutes are about 86 MB as WAV and less than 10 MB as Opus. The Opus file has chapter marks (the chapters or pages of a document, otherwise the headings), which players such as VLC show. It is not offered where the browser can't encode it: in Firefox for Android, and in Firefox on pages without HTTPS (move the player to its own window there). When there is more than one MP3 file, they go into a new folder in your browser's download folder, numbered in reading order. (Chrome still asks for each of them if you set it to ask where to save each file.) One export has at most 500 sentences and 120,000 characters, a document at most 100 chapters, a WAV file at most 30 minutes, and an Opus file at most 5 hours; anything longer is refused, so choose a smaller part.
- **Connection status icon** — toolbar icon reflects API reachability.
- **Three TTS backends** — Kokoro server (FastAPI), on-device MediaPipe (CPU/WASM product path), and on-device ONNX Runtime Web (WASM). Choose in the popup; install/test models on **Test TTS backends**. Local modes keep speech text on-device (no server fallback). ONNX English reading needs an opt-in CMUdict download. The British ONNX voices also bring a list of British pronunciations. It reads the words in it, their regular forms (such as "hibernating"), British spellings, words with hyphens and numbers (such as "1,234", "$5.50" and "10:30"). It spells names and words that it does not know letter by letter; a rule in the **Pronunciation** tab can replace them with words that it knows. It leaves out emoji and signs that have no words, such as "©". It does not read sentences in other languages. MediaPipe GPU is not offered until a WebGPU adapter and correct inference are verified.

## Privacy & data handling

- The extension does **not** hardcode a vendor cloud TTS API. In **Kokoro server** mode, text you select or extract is sent to the **Kokoro-FastAPI base URL you configure**. In **MediaPipe** or **ONNX** mode, speech text stays on-device and is never sent to that server.
- That endpoint may be **localhost**, another machine on your **LAN**, or a **remote** host you choose. If you point it at a remote server, text leaves your browser over the network to that server.
- If the configured URL uses **`http://`** (not **`https://`**) to a non-local host, that text is sent **unencrypted in transit**. LAN HTTP Kokoro setups remain supported; prefer HTTPS whenever the path is not a trusted local network. A configured **API key** is stricter: non-loopback hosts must use **HTTPS** while a key is set, because a reusable key on plain HTTP could be captured and replayed.
- Settings (API URL, voices, playback options, etc.) are stored primarily via **`browser.storage.sync`** (some values are also kept in `storage.local`). If browser sync is enabled, Chrome/Firefox may sync those settings through your browser account across devices; the extension does not run its own sync backend.
- Articles in the **reading list** (text, title and web address) are stored in `storage.local`, which is not synced, until you remove them, or until they are finished and a full list needs the space. Reading positions and bookmarks of documents are stored there too.
- The text and title of a **webpage reading** wait in memory-only `storage.session` until the player has taken them over, or until you close the tab. When you move the player to its own window or back, a copy, with the address of the page, waits there too until the player there has taken it over, or for at most 10 seconds.
- Voice models are downloaded from `huggingface.co`, and the English word lists from `raw.githubusercontent.com`, only when you ask for it. These services can see your IP address, but get no text or settings.
- There is **no** built-in telemetry or analytics in this extension. The MediaPipe library would send usage data to Google; the extension blocks that.
- See [`PrivacyPolicy.md`](./PrivacyPolicy.md) for the store-facing policy text.

Default host permissions cover localhost; non-local URLs and the two download hosts prompt for optional host permission at runtime.

## Prerequisites

- **Node.js `^20.19.0 || ^22.13.0 || >=24`** and npm (for building from source; CI uses Node 22).
- A reachable **[Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI)** instance (local Docker, LAN, or remote) for actual speech generation. Unit tests mock the API and do **not** require a live server.

## Installation & build

```bash
git clone https://github.com/Fooftilly/kokoro-extension.git
cd kokoro-extension
npm ci
npm run build
```

This creates:

- `dist/chrome` — unpacked Chrome extension
- `dist/firefox` — unpacked Firefox extension

Other commands:

| Command | Purpose |
| --- | --- |
| `npm test` | Jest unit tests |
| `npm run lint` | ESLint |
| `npm run knip` | Unused files, exports and dependencies |
| `npm run knip:shipped` | Shipped files and dependencies that only tests or scripts use |
| `npm run mutation` | Mutation testing of the audio code, about 20 minutes ([docs](./docs/mutation-testing.md)) |
| `npm run package` | Build + zip packages for store upload |

`package.json` `version` is the single source of truth for extension manifests and package filenames.

## Loading the extension

### Google Chrome

1. Open `chrome://extensions/`.
2. Enable **Developer mode**.
3. **Load unpacked** → select `dist/chrome`.

### Mozilla Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. **Load Temporary Add-on…**
3. Select `dist/firefox/manifest.json`.

## Usage

1. Configure the API base URL in the popup (default `http://127.0.0.1:8880/v1/`) and ensure Kokoro-FastAPI is reachable. If your server requires a key, enter it in **API Key** — it is sent as a `Bearer` token with every request.
2. **Highlighted text:** select text → right-click → **Send to Kokoro TTS**.
3. **Whole article:** right-click the page → **Read Article with Kokoro TTS** (or use the read-article shortcut).
4. Choose **Stream** or **Download** in settings; adjust voice mixer, speed, volume, and normalization as needed.
5. **Open a document:** click **Open Document** in the extension popup. Supported formats include EPUB, DOCX, PDF (text-based), TXT, Markdown, and HTML.
6. **Reader autoplay:** enable **Autoplay in Document reader** in the popup if desired. Browsers may block automatic sound; the player then explains that you must click **Play**. When autoplay is off, chapters start paused. **Continue to next chapter** is a separate, opt-in setting.
7. **Reader keyboard shortcut:** Firefox suggests **Alt+M**. Chrome does not assign a default shortcut for opening the reader because its extension manifest allows only four suggested shortcut keys. Use **Open Document** in the popup, or assign a shortcut at `chrome://extensions/shortcuts` (Chrome) or **Add-ons → Manage extension shortcuts** (Firefox). Reader sentence navigation uses **Alt+,** and **Alt+.** where assigned.

## Development

- Architecture, agent rules, and regression expectations: [`AGENTS.md`](./AGENTS.md)
- Contributing guide: [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- Cursor Project worker workflow: [`docs/agent-workflows/cursor-projects.md`](./docs/agent-workflows/cursor-projects.md)
- Security reporting: [`SECURITY.md`](./SECURITY.md)

Before opening a PR: `npm ci`, targeted tests as needed, `npm test`, `npm run lint`, `npm run build`. Do not edit `dist/` by hand.

## Credits

- **Kokoro TTS** via [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI)
- [Compromise](https://github.com/spencermountain/compromise) (+ dates/numbers) for text normalization
- Local `transliteration-lite.js` implementation for script conversion, including the extension's Serbian and Greek mappings
- [CMU Pronouncing Dictionary](https://github.com/cmusphinx/cmudict), downloaded separately on user request from pinned commit `74790861f652b15e4ac49015a90074ad62a27690` (SHA-256 and byte-count verified; BSD-style license in `data/CMUDICT_LICENSE`) and cached for experimental offline US-English pronunciation. The 120,000-line dictionary is not shipped in the extension or stored in this repository's final tree.
- [misaki](https://github.com/hexgrad/misaki) by hexgrad (Apache-2.0): its British word list `gb_gold.json` is downloaded together with a British ONNX voice, on user request, from pinned commit `fba1236595f2d2bf21d414ba6e57d25256afada3` (SHA-256 and byte-count verified). It is not shipped in the extension.
- [WebExtension Polyfill](https://github.com/mozilla/webextension-polyfill)
- [Readability](https://github.com/mozilla/readability) for article extraction
- [DOMPurify](https://github.com/cure53/DOMPurify), [epub.js](https://github.com/futurepress/epub.js), [JSZip](https://github.com/Stuk/jszip), [PDF.js](https://github.com/mozilla/pdf.js)

## License

[MIT](./LICENSE) © Nikola Perović
