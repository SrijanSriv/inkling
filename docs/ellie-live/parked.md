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

Measured on the M1: see [results-lfm.md](results-lfm.md). lfm answers single questions and relays injected
results in about 0.3 s, and fails three-turn memory in about 4 of 5 scenarios. With fact notes kept by the app it answers 42 of 50. Open: whether it runs fast
enough on the iPhone, and whether it is worth adding as a quick-reply voice next to ellie.

## Faster models for the voice brain (2026-12-05)

The voice app now uses gemini-3.1-flash-lite (`INKLING_LIVE_MODEL` on the Pi, from #18). On the Mac it reached
first words in 0.76 s p50 against 3.4 s for gemini-3.5-flash-lite (about 20 alternating calls each, synthetic
prompts; `experiments/ellie-live/results/gemini-models-mac-2026-12-05.jsonl`). Both chose the right tool in 32 of
32 synthetic voice requests. gemini-2.5-flash-lite is no longer served.

Parked: try other providers. Artificial Analysis (2026-12) lists Cerebras gpt-oss-120b at 0.66 s median first
token, Groq gpt-oss-20b at 1.2 s and Groq Llama 3.3 70B at 1.4 s, against 4.9 s for 3.5 Flash-Lite. Cerebras has
no permanent free tier. Groq has one, but it is a new third party and needs srijan's yes. A local model on the M1
is the other option (research report, "Hedge against 503s and long tails"). Measure each against 3.1 Flash-Lite
with the Pi's per-turn `live turn timing` logs, and check tool choice and time formats as in #18.
