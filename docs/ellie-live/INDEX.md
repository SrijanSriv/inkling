# Ellie live: what runs, what it costs, and what to build

New to this work? Start with [briefing.md](briefing.md): what Ellie Live is, where it lives, its state and the rules.

The claim: on this hardware, the evidence supports a tandem voice frontend on the iPhone with ellie as the backend, not a native full-duplex model. Moshi and personaplex both run on the M1, but every frame misses its 80 ms deadline by about 2.2 times. The iPhone frontend runs its speech work on the phone. On synthetic speech, it decides that a turn has ended 435 ms after speech stops.

The nearest other claim is that personaplex, which follows a persona, fixes moshi's problems. The test rules that out. Personaplex runs at the same speed as moshi and places injected results no better. Personaplex also hedges before a result more often: 18 of 80 trials against 7 of 80.

All speech input is synthetic, and every result predates a real microphone conversation. The hardware was one M1 MacBook Air (16 GB), one iPhone 15 Plus and one Raspberry Pi 5, all on 2026-12-04.

## Words in this note

| Word | Meaning |
| --- | --- |
| moshi | kyutai's 7B full-duplex speech model, run as `kyutai/moshiko-mlx-q4` with mlx. It listens and speaks at the same time. |
| personaplex | nvidia's `personaplex-7b-v1`, moshi's architecture tuned to follow a text persona and a voice prompt. Run as a 4-bit mlx conversion made here. |
| frame | one 80 ms step of moshi or personaplex. A real-time frame must finish in 80 ms. |
| deadline | the 80 ms budget of one frame. |
| text stream | the text token the model emits each frame. Its audio for that frame follows this token. |
| injection | putting backend text into the text stream, so the model speaks that text in its own voice. |
| opening | a moment when the user is quiet for 640 ms and the model is between words. |
| backend | the part that answers questions: a deterministic test backend, gemini on the Mac, or ellie on the pi. |
| content correct | the transcript has the fact's place word and all four digits. |
| exact | content correct, and the person's name is also correct. |
| hedge | "can't", "not sure" or a similar phrase in the text stream before the injected result. |
| cascade | the classic voice pipeline: silence detection, then speech recognition, then a language model, then speech output. |
| tandem frontend | a fast voice layer that talks with the user and hands slow work to the backend through the task runtime. |
| task runtime | the TypeScript service that gives each backend job an id and a revision, and delivers each result once. |
| end of turn | the moment the frontend decides the user has finished speaking. |
| cut-off | an end of turn before the user finished. |
| frame-clocked | an experiment that feeds audio frame by frame and ignores wall time. Its results do not depend on machine speed. |

## What was built

1. A session wrapper for moshi with injection into the text stream (`frontend/moshi_session.py`).
2. A converter and a session for personaplex on mlx (`frontend/personaplex_convert.py`, `frontend/personaplex_session.py`).
3. A whisper and kokoro cascade on the Mac, as the baseline (`cascade/`).
4. The task runtime, with revisions, cancel and stale-result dropping (`runtime/tasks.ts`, 31 tests).
5. Three backends behind one setting, `ELLIE_LIVE_BACKEND`: deterministic, gemini on the Mac, and ellie on the pi ([backends.md](backends.md)).
6. An owner-only endpoint inside inkling for spoken turns (`src/live-turns.ts`), merged as inkling#13 and running on the pi.
7. A turn-taking policy: smart turn plus a check for words that leave a sentence open ([turn-taking.md](turn-taking.md)).
8. An iPhone benchmark app and the iPhone voice app (`iphone/Bench/`, `iphone/Voice/`).
9. A dashboard at `http://127.0.0.1:8790` with every measured table and the listening pairs.

## The five questions

### 1. Which native full-duplex model runs reliably on this Mac?

Both run coherently, and neither runs in real time.

| Model | Frame p50 | Frame p95 | Frames over 80 ms | Peak memory |
| --- | --- | --- | --- | --- |
| moshi (2 runs) | 177 to 179 ms | 243 to 244 ms | 3,000 of 3,000 | 3.4 to 4.0 GB |
| personaplex (2 runs) | 172 to 193 ms | 225 to 303 ms | 3,000 of 3,000 | 3.9 to 4.0 GB |

1. Memory bandwidth bounds the frame time. The weights are about 3.5 GB, and the M1 reads about 68 GB/s.
2. A moshi session fails at frame 4,096 (5.46 minutes) in the codec library `rustymimi` 0.4.1. A new codec per conversation avoids the failure.
3. Personaplex has a 2,048-frame context, which is 2.7 minutes.

### 2. How does it compare with the cascade?

| Measure | Moshi | Mac cascade | iPhone frontend |
| --- | --- | --- | --- |
| reply starts after speech ends | -190 ms p50, 14 of 24 replies early | 2.9 s before any language model | 435 ms end of turn, plus the backend |
| hesitations cut off (16 with a 0.7 s pause) | not measured | 16 of 16 with a 300 ms rule | 3 of 16 |
| backend result not content correct | 7 of 20 at an opening | 0 (kokoro reads the text) | 0 (kokoro reads the text) |
| speech recognition error rate | not applicable | 9% (whisper) | 8.2% to 12.1% (parakeet) |

Moshi answers fast, but it often starts before the user is done. Naturalness ratings by a person are still missing. The blind listening pairs wait on the dashboard.

### 3. Can arbitrary backend results be injected mid-session?

Yes, at openings. Mid-sentence injection mostly fails.

| Condition | Moshi | Personaplex |
| --- | --- | --- |
| control, no injection | 0 of 20 | 0 of 20 |
| result ready at the first opening | 13 of 20 | 11 of 20 |
| arrives during speech, spoken at the next opening | 13 of 20 | 13 of 20 |
| arrives during speech, injected at once | 3 of 20 | 3 of 20 |
| two results, one at a time | 20 of 40 | 27 of 40 |

The errors sit in the audio, not in the text stream. Whisper read kokoro's digits correctly in 3 of 3 pairs. Whisper dropped moshi's digits in 3 of 3. A spoken lead-in ("one moment") did not help: 9 of 20 against 13 of 20 at an opening.

### 4. Does the frontend stay responsive while ellie works?

Yes. The task runtime keeps the voice layer free while the backend works. A revision drops the old answer as stale, and a cancel withdraws a turn that has not started.

| Backend | Answered | Submit to result p50 | p90 |
| --- | --- | --- | --- |
| gemini on the Mac | 18 of 20 | 2,887 ms | 3,628 ms |
| ellie on the pi | 20 of 20 | 3,242 ms | 18,185 ms |

The 2 gemini failures were Google quota errors, and each reached the frontend as a failed task. The slow ellie turns come from gemini itself. One model call took 18,160 ms, and the queue, endpoint and tunnel added about 25 ms.

### 5. What is the most promising improvement?

The backend wait. Ellie's answer arrives whole after about 3 s, so the phone cannot speak its first sentence earlier. Streaming ellie's reply sentence by sentence would cut that wait. A second model request when the first is slow would cut the 8 to 18 s tail.

## What the problem is

Every number above is a stage measured on synthetic speech. The iPhone voice app combines all the stages, but nobody has timed it in a real conversation. The turn policy's 3 of 16 also comes after rule changes made on those same 100 turns.

## Why it happens

The tests had to be repeatable, so they used synthetic voices and frame-clocked runs. Real speech adds room noise, real hesitations, Hindi and Hinglish, and network delay to the pi.

## What to do

Time the iPhone voice app in real conversations.

1. Hold 5 short conversations with ellie through `iphone/Voice/`, each with one question that needs a lookup.
2. Copy `Documents/Conversations/*/transcript.json` from the phone. Each turn records `replyMs`.
3. Count the cut-offs by listening to `conversation.m4a`.
4. Compare the end-to-end time and the cut-offs with the stage numbers in this note.

## Why this action

The voice app already holds every result of this research: streamed recognition, the turn policy, kokoro on the phone, fillers and revisions. A real-conversation test checks the one claim no synthetic test can check. Streaming ellie's reply would speed up a system whose real speed is still unmeasured.

## What you must not change

1. Ellie's permission rules stay as they are. A spoken turn cannot approve a draft or call `confirm_send`.
2. The live-turns endpoint stays off unless `INKLING_LIVE_SECRET` is set, and listens only on loopback or Tailscale.
3. The task runtime drops stale revisions and delivers each result once. The 31 runtime tests check this.
4. Experimental services bind to 127.0.0.1 only. Conversations stay on the phone.

## What you can run

1. Dashboard: `http://127.0.0.1:8790` (already running).
2. Runtime with a real backend: see "What to do: run a path" in [backends.md](backends.md).
3. Injection test: `frontend/.venv/bin/python frontend/exp_inject.py --model {moshiko,personaplex} --trials 20 --seed 11`.
4. Runtime tests: `npx tsx --test experiments/ellie-live/runtime/*.test.ts`.
5. The iPhone voice app: run `xcodegen` in `iphone/`, build the Voice target in Xcode, and install it on the phone.

## Where to look

| Claim | Source |
| --- | --- |
| frame time, both models | [results-personaplex.md](results-personaplex.md), `results/steps-*-2026-12-04.json` |
| session failure at frame 4,096 | `results/moshi-steps-2026-12-04b.json`, [results-phase1.md](results-phase1.md) |
| injection, moshi and personaplex | `results/inject-compare-2026-12-04.json`, [results-personaplex.md](results-personaplex.md) |
| moshi turn-taking, cascade stages, lead-in | [results-phase1.md](results-phase1.md) |
| iPhone recognition and speech output | [results-iphone.md](results-iphone.md), `results/iphone-bench-2026-12-04.json` |
| turn policy on the Mac and the iPhone | [turn-taking.md](turn-taking.md), `results/iphone-turn-2026-12-04.json` |
| real backends and the slow ellie turns | [backends.md](backends.md), `results/backend-*-2026-12-04.jsonl` |
| design and task contract | [architecture.md](architecture.md) |
| models, versions and licences | [research-matrix.md](research-matrix.md), [install.md](install.md) |

## The check

1. **The reader's case.** Run `frontend/compare_inject.py` on both injection folders. It must print 13, 13, 3 and 20 of 40 for moshi, and 0 of 20 for both controls.
2. **The case that must still succeed.** Run the runtime tests. All 31 must pass, including stale-revision dropping and the backend failure cases.
3. **A decoy.** The claim "whisper drops the digits, not moshi" fits any single failed transcript. It fails a paired test on the same three facts. Whisper wrote all four digits from kokoro's audio in 3 of 3 clips. Whisper dropped digits from moshi's audio in 3 of 3. Three pairs is a small sample.

## Done when

1. Every number in this note matches its source file.
2. The 5 real conversations give an end-to-end time and a cut-off count.
3. The blind listening ratings on the dashboard are filled in.

## Out of scope

1. A faster Mac or a CUDA GPU for moshi or personaplex. The brief rules out buying or renting one.
2. Personaplex with other voices or personas. The voice prompt's effect on the voice is unverified.
3. Hindi and Hinglish speech, and the official full-duplex-bench data.
4. Streaming ellie's reply, and a second request for slow gemini calls.
5. A moshi fix for digits spoken mid-sentence.
