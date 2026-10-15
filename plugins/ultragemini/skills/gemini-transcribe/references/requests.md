# Transcription requests, outcomes and glossary

Use [romanian.json](romanian.json) for `ro-RO`, the default, or
[english.json](english.json) for `en-US`. Replace project and original-media
placeholders, classify privacy and write the request outside the media folder.
Exactly one video or audio item is accepted, up to 28 minutes. Use source
`startSec`/`endSec` for a window. The model is gemini-3.5-transcribe.

Do not include task, preset, schema, bindings, fps, resolution, thinking or output
token controls. The runner prepares mono 16 kHz FLAC and uses Interactions.

| Outcome | Meaning | Cached | Required response |
| --- | --- | --- | --- |
| words | One or more proposed words | Yes | Keep every word unverified until checked |
| no_speech_confirmed | No words and measured whole-window true peak below -50 dBFS | Yes | Report measured near-digital silence |
| empty_unverified | No words while local audio is present | No | Report review_required and review original audio |
| Non-completed provider status | Failure unless polling reaches completed before deadline | No | Report the failure; never claim silence |

The result keeps `rawText`, `rawWords`, corrected `text`, `words`, `corrections`
and `silences`. NFC normalization converts Romanian cedilla letters ş/ţ/Ş/Ţ to
comma-below ș/ț/Ș/Ț. Every processed word has `verification: "unverified"`.
Times in processed words, corrections and silences are source seconds; rawWords
retain proxy-local evidence. Text indexes are recomputed as UTF-8 byte offsets.

`glossary` is an array of at most 200 explicit `{from, to}` pairs. Each string is
at most 64 characters. `from` is a whole sequence of 1-4 words, matched without
case or diacritics; it is not a fuzzy spelling matcher. Longer matching aliases
win. A replacement preserves the first-to-last timing span and splits it among
new words in proportion to character length. Corrected words carry
`corrected: true`, with the edit recorded in `corrections[]`. Always expose the
correction and original evidence; never present an alias as verified speech.

`inSilence` flags a word midpoint inside a measured silencedetect interval
(-40 dB, at least 0.3 s). It is a limited warning, not voice detection.
Hallucinations over music or tones may have `inSilence: false`; review them.
Timestamp resolution is 0.1 s. Measured word timing agreement was median 0.08 s
and worst 1.04 s against faster-whisper, not ground truth. Never use vision
timestamps for captions; verify consequential timings against original audio.
