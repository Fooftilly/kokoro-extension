# Experimental English dictionary frontend for ONNX

CMUdict is licensed by Carnegie Mellon University (license in `data/CMUDICT_LICENSE`) and downloaded **only after a user clicks Download** in the TTS model manager. The exact revision is pinned, downloaded bytes are checked against an embedded SHA-256 digest and size, and the dictionary is saved in extension Cache Storage for offline inference. The large upstream dictionary is not bundled or committed to the PR. The source is `cmusphinx/cmudict` commit `74790861f652b15e4ac49015a90074ad62a27690` with blob `2c0411740cce3e2026a80b90b650d5f6a7258164`. All ARPABET→IPA logic is original extension code; no unlicensed phonemizer or external executable WASM is bundled.

Pronunciations are US English dictionary words (for British voices, see [British voices](#british-voices)) and their regular forms (see below). Numbers are read as words (see below). The player spells other unknown words (see below); on the page Test TTS backends they fail closed, so that it shows what the dictionary lacks. Letters and digits of other scripts always fail closed. There is no remote speech fallback. Supported long sentences are split at normalized word boundaries into at most 510 phonemes per graph, with attached punctuation retained. The full request is validated before inference, and combined output retains the ten-minute PCM bound; requests remain limited to 20,000 text characters. Cancellation discards the active run's result and skips remaining chunks. Stress placement and prosody across chunk boundaries are not validated against Kokoro's training frontend. No claim of full English or multilingual coverage, perceptual quality, arbitrary long-form reading or POS-sensitive heteronyms is made.

## Regular forms of dictionary words

`english-word-forms.js` ([#213](https://github.com/Fooftilly/kokoro-extension/issues/213)) builds a missing word from a dictionary word: "hibernating" from "hibernate", "labourers" from "laborer". A word with hyphens is read part by part if every part is known. All rules are original code. The entry in the dictionary always wins, and a word that no rule explains stays unknown: nothing is guessed from its letters.

Each rule was measured against CMUdict itself: every entry that a rule can build was hidden, built by the rule, and compared with the entry. Stress marks and the choice of the unstressed vowel do not count, because CMUdict varies these between related words. "Common" are the entries that are also in a list of the 50,000 most frequent words of English film subtitles ([FrequencyWords](https://github.com/hermitdave/FrequencyWords) 2018).

| Rule | Entries | Agree | Common entries | Agree |
| --- | ---: | ---: | ---: | ---: |
| -s | 14,242 | 94.4 % | 6,445 | 96.0 % |
| -'s | 6,270 | 96.2 % | 0 | - |
| -ed | 4,628 | 94.1 % | 2,795 | 94.3 % |
| -ing | 4,491 | 91.8 % | 2,535 | 93.2 % |
| -ly | 1,535 | 89.8 % | 735 | 91.0 % |
| -ness | 385 | 89.1 % | 132 | 91.7 % |
| -less | 163 | 96.3 % | 90 | 96.7 % |
| British spelling | 61 | 86.9 % | 42 | 92.9 % |
| un- | 571 | 89.7 % | 267 | 94.0 % |

Many of the misses are variants inside CMUdict and not wrong speech ("actually", "differently"). Others are real: "abusing" gets the S of the noun "abuse". Rules that agreed less often were left out, such as re-, dis-, sub-, -er, -ism, and joining two words ("smartwatch").

Of the 48,412 words in the list, 8,681 are not in CMUdict. The rules add 780 of them. Most of the rest are names and foreign words, or have hyphens.

Reading by parts covers 1,309 words with hyphens. For this voice, `text-processor.js` keeps the hyphens between letters; for the others it puts a space in their place. When a part is unknown, the word is read without the hyphen if that is a known word, because PDF files and copied text have words that were split at the end of a line ("com-piler").

## Unknown words

In the player and in exported audio, a word that is still unknown is spelled with the names of its letters, "Jinping's" as "J I N P I N G's". So one name no longer stops the reading, and nobody can take the letters for a guessed pronunciation. Accents are left out before the lookup, because the dictionary has none: "Beyoncé" has the entry "beyonce", but "résumé" is read like "resume". For this voice, `text-processor.js` does not write accents as sounds ("façade" as "fachade"), as it does for the others.

Some abbreviations are in the dictionary only as another word ("un", "id") or with a wrong letter ("gdp"). `SPELLED` in `english-g2p.js` lists those that are read as letters. "US", "IT", "WHO", "LA", "LED" and "UPS" stay words in a text in capitals ("TELL US NOW"). "re-" before a hyphen is read as in "return". A capital "A" is the letter after a hyphen ("grade-A") and, inside a sentence, before a small letter or a mark ("Vitamin A is"). Before another capital it stays the article, because the text may be a title. Before a dot or a comma it is always the letter ("A. A. Milne"), and "A4" comes to this voice in one piece. Before a separate number it is the letter after a small word ("the A 1 road") or if the sentence goes on in small letters ("an Audi A 3 and"). A sentence that starts with "A" and a number ("A 5-year plan") and a title ("Why A 4-Day Week Works") keep the article. "AT" is spelled in "AT&T". Two or more hyphens are a dash.

Before a capitalized name, common titles are read in full and without a pause at the dot: "Dr. Smith" as "Doctor Smith", "St. John" as "Saint John", "Lt. Col. Jones" as "Lieutenant Colonel Jones". `TITLES` in `english-g2p.js` lists them.

"St." and "Dr." can also be the end of a street name. `isStreet()` decides that by the word before them:

- Without a capitalized name before it, it is the title ("met Dr. Smith"). A word that often begins a sentence ("When Dr. No"), a weekday and a month are no street names. For "St.", neither are words such as "Mount" and "New" ("Mount St. Helens").
- With such a name, both are the street if a number stands before it ("12 Elm Dr."), or if a word that begins a sentence follows ("Main St. The shop"). For "Dr.", nothing else counts, so "On Elm Dr. King" is "Doctor King".
- "St." is also the street after any other such name ("to Main St. Police came", "Wall St. Banks"), except before a common name of a saint ("New York St. Patrick's Day"). After "on", "near" and similar words it is the street before those too ("on Main St. John waited"). Without the dot it is the street only after "Wall" or by the rules above.
- "St." is the street after an ordinal ("42nd St."), except before a common name of a saint ("the 50th St. Patrick's Day").

A street without a number before the name of a person ("left Elm Dr. Peter came") and a saint who is not in the list ("Visit St. Olga") are read wrongly.

A sentence in another language is still refused. It counts as one if at least three unknown words start with a small letter and they are at least a quarter of all words.

Sentences that the voice reads, after the text step of the player (2026-12-24, text from [NLTK data](https://github.com/nltk/nltk_data)):

| Text | Before | Now |
| --- | ---: | ---: |
| Australian farm news, 941 sentences | 74 % | 99 % |
| Australian science news, 958 sentences | 72 % | 100 % |
| A computer science paper as PDF, 707 sentences | 56 % | 98 % |

The rest of the paper is mostly program code. Of 3,271 sentences from the European Parliament in nine other languages, 88 % are refused.

## Numbers and symbols

`english-numbers.js` spells numbers as words of the dictionary, by fixed rules in original code:

| Written | Spoken |
| --- | --- |
| 1,234 | one thousand two hundred thirty four |
| 1984, 2005, 2026 | nineteen eighty four, two thousand five, twenty twenty six |
| 3.14, 2.0.1 | three point one four, two point zero point one |
| 007, or more than 15 digits | digit by digit |
| $5.50, £3 million, 30% | five dollars and fifty cents, three million pounds, thirty percent |
| 10:30, 9:00, 5 p.m. | ten thirty, nine o'clock, five P M |
| 22nd, 1990s, -5, 12-15 | twenty second, nineteen nineties, minus five, twelve to fifteen |

Every number with four digits from 1100 to 1999 and from 2010 to 2099 is read like a year, because the text does not say if it is one. Capitals before a digit are read as letters ("MP3"), at most three of them. Symbols of mathematics and money, "&", "@", "%", "/", "°", "§" and fractions such as "½" are read as words. Some are only in their place: "<", ">" and "~" before a number or an amount, "*" between numbers, "²" and "³" after a number, a single letter or a unit, other powers ("10⁻³", "10^-3") after a number, and "#" in "C#". After a year or a remark in brackets, a raised number is a footnote. Brackets, a dash between spaces, "–", "•", "|" and "→" are read like the nearest mark that Kokoro knows. "ﬁ", subscripts and hyphens that do not break are read like the usual characters, and invisible characters are ignored.

In the player and in exported audio, emoji and all other symbols are left out, such as "©", "™", "*" around a word and the number of a footnote ("word²", "(WHO)²"). On the page Test TTS backends they fail closed. Letters and digits of other scripts and currency signs without a word inside an English sentence always fail closed, because leaving them out could change what the sentence says.

To measure again: `node scripts/measure-english-word-forms.mjs cmudict.dict words.txt`.

## British voices

CMUdict is American. A British voice that speaks its sounds is often misheard: "pot" as "part", "birch" as "butch", "fifty bonds" as "fifty barns" ([#448](https://github.com/Fooftilly/kokoro-extension/issues/448)). So a British voice brings the British word list of [misaki](https://github.com/hexgrad/misaki) (`gb_gold.json`, Apache-2.0, 2.8 MB), the text frontend that was made for Kokoro. The commit, size and SHA-256 are fixed in `model-catalog.js`. CMUdict is still needed.

Words heard wrong in 25 sentences (216 words), with the same model (2026-12-26):

| Voice | American sounds | British sounds |
| --- | ---: | ---: |
| bf_emma | 6 | 4 |
| bf_isabella | 7 | 4 |
| bm_fable | 8 | 4 |
| bm_george | 7 | 5 |

An accent recognizer ([dima806/english_accents_classification](https://huggingface.co/dima806/english_accents_classification)) heard England in 4 of 25 sentences of bm_fable with American sounds and in 14 with British ones, and for bm_george in 17 and 24. For the two female voices it heard England in all sentences both times.

`british-english-words.js` keeps the British sounds in the notation of CMUdict, so numbers, letters, titles and the regular forms work the same. "Z" is "zed", although the list has "zee". A word is looked up in this order:

| Source | Share of the words of Australian news | Agrees with the list, for common words |
| --- | ---: | ---: |
| The British list | 86 % | |
| Regular form of a British word | 11 % | 95.9 % |
| CMUdict with British sounds, by rule | 1.7 % | 85.7 % |

A form can have several base words in the list: "denied" has "deni" and "deny". CMUdict decides: the base has to give CMUdict's own pronunciation of the form, by the consonants and the stressed vowel. If no base does, the first one is used, because the British word is often said differently ("processed"). Names such as "Vegas" are no forms: "Vega's" would end in Z. Forms with "-ed" and "-ing" have the sound of the verb, where the list has one ("bowed", "lived").

The last column hides each entry of the list that is also among the 50,000 most frequent words, builds it, and compares the two. As above, stress and the unstressed vowel do not count. The words left over (1.2 %) are spelled.

- The rules leave out the R after a vowel ("Marbury"), except before another vowel, and use the British vowels. They cannot know every name: "Hamburg" and "Chicago" are right only because they are in the list.
- A word with several pronunciations has the usual one, as with CMUdict: "use" is always the verb.
- An R is not heard between two words ("better and better").
