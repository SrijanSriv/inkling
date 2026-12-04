# Parked

Things noticed and set aside on purpose, to come back to. Each entry says what was seen, when, and what is
still unknown. Remove an entry once it is done or dropped. Back to [INDEX.md](INDEX.md).

## Voice app storage (2026-12-04)

The iPhone Voice app (`local.ellielive.voice`) took about 1.8 GB on the phone:

| Part | Size |
| --- | --- |
| App bundle (code 22 MB, Smart Turn 31 MB, Silero VAD 1 MB) | 55 MB |
| Downloaded models, Parakeet and Kokoro (`Library/Application Support`) | 397 MB |
| Core ML compiled cache (`Library/Caches/local.ellielive.voice/com.apple.e5rt.e5bundlecache`) | 1.3 GB |
| Recorded conversations (`Documents/Conversations`) | 72 MB |

The cache size is unexplained. The guess, unchecked, is that it grew across the many reinstalls that day.
First check: delete the app, install once, open voice mode once, measure again.

## An open session keeps recording (2026-12-04)

A voice session left open keeps writing the microphone to `mic.caf`. The 17:43 session reached 52.5 MB
in about 15 minutes. An install killed it before it wrote `transcript.json`. Decide whether a session
should stop itself after a long silence, and whether raw `mic.caf` should be kept by default.

## Noise (2026-12-04)

The living-room conversation showed that a noisy room still confuses turn-taking, after fixes 7 and 8
(see [first-conversation.md](first-conversation.md)). Parked until the quiet case is verified.

## A single speech-to-speech model as the quick-talk frontend (2026-12-05)

Idea: a small speech-to-speech model on the phone handles quick talk, and Ellie does the real work.
`docs/lfm-audio-benchmark-results.md` (October, on the main checkout) tested LFM2.5-Audio-1.5B on a laptop CPU:
first audio in about 2 s, but it misheard context given by voice. Next step if picked up: measure it on
the Mac the same way as Moshi (reply time, understanding, injecting results).
