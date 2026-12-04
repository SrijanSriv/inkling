# Ellie live, phase 1: what runs on this Mac

The claim: on this M1, moshi speaks a backend result inside a running conversation, but it cannot run in real time. Correct placement of the result depends on timing: 13 of 20 trials at an opening, 3 of 20 mid-sentence. The evidence points to a tandem cascade as the next step, not to a native model on this Mac.

The nearest other claim is that moshi says the facts by chance. The control rules that out: with no injection, 0 of 20 trials contained the fact.

All numbers come from one M1 MacBook Air (16 GB) on 2026-12-04. All speech input is synthetic macOS speech. Nothing ran in real time on a microphone.

## Words in this note

| Word | Meaning |
| --- | --- |
| moshi | kyutai's 7B full-duplex speech model, run here as `kyutai/moshiko-mlx-q4` with mlx. It listens and speaks at the same time. |
| frame | one 80 ms step of moshi. A real-time frame must finish in 80 ms. |
| deadline | the 80 ms budget of one frame. |
| text stream | the text token moshi emits each frame. Its audio for that frame follows this token. |
| injection | putting backend text into the text stream, so moshi speaks that text in its own voice. |
| opening | a moment when the user is quiet for 640 ms and moshi is between words. |
| backend | the part that answers questions. In these tests, a deterministic backend returns a random made-up fact. |
| content correct | the transcript has the fact's place word and all four digits. |
| exact | content correct, and the person's name is also correct. |
| cascade | the classic voice pipeline: silence detection, then speech recognition (whisper), then a language model, then speech output (kokoro). |
| tandem cascade | a fast voice frontend that talks to the user and hands slow work to the backend through the task runtime. |
| task runtime | the TypeScript service that gives each backend job an id and a revision, and delivers each result once. |
| debounce | the wait after an end-of-turn signal before the end of turn is confirmed. |
| frame-clocked | an experiment that feeds audio frame by frame and ignores wall time. Its results do not depend on machine speed. |

## What happens

1. A synthetic user asks moshi a question, for example "Where is my friend waiting?".
2. The deterministic backend makes a fact, for example "Farah is waiting at room six five nine seven."
3. The voice frontend waits for an opening, or injects at once, depending on the condition.
4. The injection queues the fact's tokens into moshi's text sampler, word by word.
5. Moshi produces audio for each frame from that frame's text token.
6. Whisper transcribes moshi's output, and a script scores the transcript against the fact.

## What the problem is

1. Moshi misses the deadline on every frame. In the quietest run, the median frame took 184 ms over 4,096 frames.
2. One moshi session fails at frame 4,096, which is 5.46 minutes. The codec library `rustymimi` 0.4.1 has an 8,192-position table.
3. Injection works, but not reliably. Content correct: 13 of 20 at an opening, 3 of 20 mid-sentence.
4. The cascade loses no words, but it is slow and cuts users off. The median voice layer took 2.9 s before any language model. A 300 ms silence rule ended all 16 turns that had a 0.7 s hesitation.

## Why it happens

1. The frame time is bound by memory bandwidth. The weights are about 3.5 GB, and the M1 reads about 68 GB/s. Reading the main model once therefore takes at least 52 ms per frame. The measured model step took 127 ms (median).
2. Mid-sentence injection fails mostly in the audio. The text stream holds the forced digits, but moshi's audio drops or merges them: "six five nine seven" became "room 697". Whisper read the same sentence from kokoro correctly in 3 of 3 pairs.
3. Silence rules cannot tell a pause from an end of turn. A 0.7 s "um" looks the same as a finished sentence.

## What to do

1. Build the tandem cascade, with turn detection and streaming speech recognition in the voice frontend.
2. Keep moshi injection as a research path. The next test is slower pacing of digits in the forced schedule.
3. Run the voice frontend on the iPhone 15 Plus. The phone test found streamed transcription and 136 ms speech output, but end-of-turn detection still cuts hesitations or waits about 1.5 s ([results-iphone.md](results-iphone.md)).

## Why this action

The tandem cascade keeps every word of the backend result, because kokoro reads the text exactly. Moshi on this Mac cannot meet the deadline, so moshi cannot serve live users here. A faster Mac or a CUDA GPU would change that. Neither is available, and the brief rules out renting one.

## What you must not change

1. Ellie's permission rules stay as they are. A send still waits for a yes in a later message.
2. The task runtime drops stale revisions and delivers each result once. The 17 runtime tests check this.
3. Experimental services bind to 127.0.0.1 only.

## Where to look

| Claim | Source |
| --- | --- |
| frame time, session failure at frame 4,096 | `experiments/ellie-live/results/moshi-steps-2026-12-04b.json`, `results/phase1b-2026-12-04.log` |
| injection rates | `results/inject-2026-12-04/results.json`, `results/summary.json` |
| turn-taking | `results/turns-2026-12-04/results.json` |
| cascade stages and cut-off hesitations | `results/cascade-2026-12-04.json` |
| full tables | [results-phase1.md](results-phase1.md) |
| iPhone voice frontend | [results-iphone.md](results-iphone.md), `results/iphone-bench-2026-12-04.json` |
| personaplex against moshi | [results-personaplex.md](results-personaplex.md), `results/inject-compare-2026-12-04.json` |
| real backends (gemini on the Mac, ellie on the pi) | [backends.md](backends.md), `results/backend-gemini-2026-12-04.jsonl`, `results/backend-ellie-2026-12-04.jsonl` |
| design and task contract | [architecture.md](architecture.md) |
| models and versions | [research-matrix.md](research-matrix.md), [install.md](install.md) |

## The check

1. **The reader's case.** Run `frontend/exp_inject.py --trials 20 --seed 11 --kinds opening`. Content correct must stay near 13 of 20, and the control must stay at 0 of 20.
2. **The case that must still succeed.** Run the runtime tests with `node --test runtime/*.test.ts`. All 17 must pass, including stale-revision dropping.
3. **A decoy.** The claim "whisper drops the digits, not moshi" fits any single failed transcript. That claim fails a paired test on the same three facts. Whisper wrote all four digits from kokoro's audio in 3 of 3 clips. Whisper dropped digits from moshi's audio in 3 of 3. The clips are in `results/listening/`. Three pairs is a small sample.

## Done when

1. Every number in this note matches `results/summary.json` or the named result file.
2. The dashboard at `http://127.0.0.1:8790` shows the injection, turn-taking, cascade and listening data.
3. The lead-in test result is in [results-phase1.md](results-phase1.md). The lead-in did not help: 9 of 20 against 13 of 20 at an opening.

## Out of scope

1. Personaplex beyond one voice and one persona. Its injection results are in [results-personaplex.md](results-personaplex.md).
2. Speaking real backend answers aloud. Both real backends answer through the runtime ([backends.md](backends.md)), but no voice test used them yet.
3. Real microphone speech, Hindi and Hinglish, and the official full-duplex-bench data.
4. A live iPhone conversation. The phone test used synthetic audio only.
