# Privacy Policy for Kokoro TTS Sender

**Last Updated:** December 26, 2026

## Introduction

Kokoro TTS Sender ("we," "our," or "the extension") is a browser extension that converts text from web pages and documents into speech. You choose what makes the speech: a **Kokoro-FastAPI** server that **you** configure and control, or a voice engine on your own device (**MediaPipe** or **ONNX**). This Privacy Policy explains what the extension does with data.

## Data collection

The extension does not collect personal data for advertising or analytics, and it does not include telemetry that phones home to the extension author.

**With MediaPipe or ONNX**, speech is made on your device. The text is not sent to a server, also not if speech generation fails.

**With the Kokoro server**, speech generation works by sending the text you select, open or paste (or article content extracted for “Read Article”) to the **API base URL you configure** in settings. The default is a local address (`http://127.0.0.1:8880/v1/`), but you may point the extension at a LAN or remote Kokoro-FastAPI endpoint. In those cases, text is transmitted over the network to that endpoint. If you configure a remote (or other non-local) **`http://`** URL rather than **`https://`**, that text is sent **unencrypted in transit** (cleartext HTTP). Prefer HTTPS for any endpoint that leaves a trusted local network. If you enter an **API key** for the server, it is sent only to that server, and only over HTTPS or to this computer.

## Data usage

- **Text processing:** Text to be read is sent only to your configured Kokoro-FastAPI endpoint to generate audio, and only if you have chosen the Kokoro server.
- **Downloaded voice data:** Voice models and the pronunciation dictionary that you download are stored in this browser until you remove them.
- **Settings:** Preferences (API URL, the optional API key, voice selection, playback options, normalization toggles, theme, etc.) are stored primarily in the browser’s **`storage.sync`** API (with some values also mirrored in `storage.local`). When browser sync is enabled for your account, the browser provider (e.g. Chrome/Firefox) may synchronize those settings across your signed-in devices according to that provider’s policies. The extension author does not operate a separate settings sync service. The API key is stored as plain text, like the other settings.
- **Reading list:** If you add an article to the reading list, its text, title and web address are stored in this browser (**`storage.local`**, which is not synchronized) until you remove it, or until it is finished and a full list needs the space. Your position in the article is deleted with it.
- **Webpage player:** The text and title of a reading wait in the browser's memory (**`storage.session`**) until the player has taken them over, or until you close the tab if it does not. They are not written to disk. When you move the player to its own window or back into the page, a copy, with the address of the page, waits in the browser's memory (**`storage.session`**) until the player there has taken it over, or for at most 10 seconds if it does not. The window remembers the address until you close it, for its "Go to page" button.
- **Document reader:** Reading positions and bookmarks for documents that you open, with the document's name, are also stored in `storage.local`. The text of the open chapter is stored there until you close the reader.

## Third-party sharing

The extension does not share data with third parties for analytics or advertising. It communicates with:

- The web pages you use it on (to extract text and show the overlay),
- The Kokoro-FastAPI endpoint you configure,
- **Hugging Face** (`huggingface.co` and its file servers), only when you download a voice model for MediaPipe or ONNX, and
- **GitHub** (`raw.githubusercontent.com`), only when you download the English pronunciation dictionary or a British voice for ONNX.

The downloads from Hugging Face and GitHub do not contain your text or settings. As with every download, these services can see your IP address and what is downloaded.

If your endpoint is operated by someone else, their privacy policy applies to data they receive. The same goes for Hugging Face and GitHub.

## Permissions

The extension requests permissions needed to function, including:

- **Access to website content** — extract article/selection text and display the playback overlay.
- **Notifications** — status and error messages.
- **Downloads** — save generated audio when “Download” mode is selected or when you use **Save** in the player, and save test results that you export.
- **Host access** — default localhost permissions; optional host permission for a non-local API URL that you configure, and for `huggingface.co` or `raw.githubusercontent.com` when you download voice data.

## Changes to this policy

We may update this Privacy Policy from time to time. Any changes will be posted on this page.

## Contact

If you have questions about this Privacy Policy, open an issue on the extension’s GitHub repository. For security vulnerabilities, see [`SECURITY.md`](./SECURITY.md) and use private reporting when available.
