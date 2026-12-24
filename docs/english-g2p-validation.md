# Experimental US-English dictionary frontend for ONNX

CMUdict is licensed by Carnegie Mellon University (license in `data/CMUDICT_LICENSE`) and downloaded **only after a user clicks Download** in the TTS model manager. The exact revision is pinned, downloaded bytes are checked against an embedded SHA-256 digest and size, and the dictionary is saved in extension Cache Storage for offline inference. The large upstream dictionary is not bundled or committed to the PR. The source is `cmusphinx/cmudict` commit `74790861f652b15e4ac49015a90074ad62a27690` with blob `2c0411740cce3e2026a80b90b650d5f6a7258164`. All ARPABET→IPA logic is original extension code; no unlicensed phonemizer or external executable WASM is bundled.

Pronunciations are US English dictionary words and their regular forms (see below). Other unknown words, numbers and glyphs fail closed without remote speech fallback. Supported long sentences are split at normalized word boundaries into at most 510 phonemes per graph, with attached punctuation retained. The full request is validated before inference, and combined output retains the ten-minute PCM bound; requests remain limited to 20,000 text characters. Cancellation discards the active run's result and skips remaining chunks. Stress placement and prosody across chunk boundaries are not validated against Kokoro's training frontend. No claim of full English or multilingual coverage, perceptual quality, arbitrary long-form reading or POS-sensitive heteronyms is made.

## Regular forms of dictionary words

`english-word-forms.js` ([#213](https://github.com/Fooftilly/kokoro-extension/issues/213)) builds a missing word from a dictionary word: "hibernating" from "hibernate", "labourers" from "laborer". A word with hyphens is read part by part if every part is known. All rules are original code. The entry in the dictionary always wins, and a word that no rule explains still fails closed: nothing is guessed from its letters.

Each rule was measured against CMUdict itself: every entry that a rule can build was hidden, built by the rule, and compared with the entry. Stress marks and the choice of the unstressed vowel do not count, because CMUdict varies these between related words. "Common" are the entries that are also in a list of the 50,000 most frequent words of English film subtitles ([FrequencyWords](https://github.com/hermitdave/FrequencyWords) 2018).

| Rule | Entries | Agree | Common entries | Agree |
| --- | ---: | ---: | ---: | ---: |
| -s | 14,157 | 94.4 % | 6,433 | 96.0 % |
| -'s | 6,255 | 96.2 % | 0 | - |
| -ed | 4,612 | 94.1 % | 2,790 | 94.3 % |
| -ing | 4,484 | 91.8 % | 2,533 | 93.2 % |
| -ly | 1,535 | 89.8 % | 735 | 91.0 % |
| -ness | 380 | 89.2 % | 132 | 91.7 % |
| -less | 163 | 96.3 % | 90 | 96.7 % |
| British spelling | 59 | 88.1 % | 42 | 92.9 % |
| un- | 571 | 89.7 % | 267 | 94.0 % |

Many of the misses are variants inside CMUdict and not wrong speech ("actually", "differently"). Others are real: "abusing" gets the S of the noun "abuse". Rules that agreed less often were left out, such as re-, dis-, sub-, -er, -ism, and joining two words ("smartwatch").

Of the 48,412 words in the list, 8,993 are not in CMUdict. The rules add 780 of them, and reading by parts adds 1,620 with hyphens. Most of the rest are names and foreign words.

To measure again: `node scripts/measure-english-word-forms.mjs cmudict.dict words.txt`.
