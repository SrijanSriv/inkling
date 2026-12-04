# Turn-taking: when the voice frontend may answer

Back to the [main note](INDEX.md). Words follow the main note's word list, plus the words below.

The claim: a two-stage end of turn, with smart turn and the streaming transcript voting, commits 435 ms after speech ends (median). It cut off 2 of 16 hesitations. The safe alternatives took 818 ms (silence rule, 0 of 16) or 1,450 ms (the iPhone recognizer's own detector, 2 of 16).

On the iPhone, with the recognizer's own streaming transcript, the same policy cut off 3 of 16 at 434 ms (median).

All results use synthetic speech or smart turn's own test set, never a real conversation.

## Words in this note

| Word | Meaning |
| --- | --- |
| smart turn | pipecat's open model (`smart-turn-v3.2-cpu.onnx`, 8 MB, BSD-2-Clause) that reads the last 8 s of audio and gives a probability that the turn is complete. |
| soft end | the moment the frontend starts reversible work: choosing a filler, starting the model. Speech cancels it. |
| hard end | the moment the frontend commits to speaking. |
| hanging word | a last word that leaves a sentence open: "um", "so", "for", "and", "matlab", "toh". An empty transcript after speech also counts as open. |
| silence ceiling | the silence after which the turn ends regardless, 1,600 ms. |
| cut-off | a hard end before the person finished. |

## What happens

1. Silero marks each 32 ms frame as speech or silence.
2. After 200 ms of silence, smart turn runs, then again every 160 ms while the silence lasts.
3. Smart turn at 0.5 or more gives a soft end.
4. Smart turn at 0.7 or more, at least 400 ms of silence, and no hanging word gives a hard end.
5. The silence ceiling gives a hard end in every other case.
6. Speech before the hard end returns to listening and cancels the soft-end work.

The rules live in `experiments/ellie-live/turn/policy.py`, with no model inside, so the iPhone can run the same rules.

## What the problem is

1. A 300 ms silence rule cut off 16 of 16 hesitations. An 800 ms rule cut off none, but every reply waits 818 ms.
2. The iPhone recognizer's own detector is fast or safe, not both. It cut 10 of 16 at 487 ms, and 2 of 16 at 1,450 ms.
3. Smart turn alone, at one check, cut off 8 to 14% of real English pauses and 40 to 51% of Hindi mid-sentence fillers.

## Why it happens

1. Silence carries no meaning. A pause after "um" looks the same as a pause after a full sentence.
2. Smart turn listens to prosody. The synthetic hesitations end with falling prosody, so smart turn alone cut 9 of 16.
3. The streaming transcript sees the words. A last word such as "for" or "um" shows the sentence is open.

## What to do

1. Use policy v2 with the transcript vote in the voice frontend, on the iPhone beside the streaming recognizer.

## Why this action

Policy v2 keeps the cut-off rate of the slowest safe option and halves the wait. Smart turn alone is as fast but cuts 9 of 16. The 800 ms silence rule is as safe but waits 818 ms.

## Results

Synthetic turns: 100 turns, 4 voices, 16 with a 0.7 s hesitation.

| Policy | Cut-offs (hesitations) | Hard end after speech, p50 | p90 |
| --- | --- | --- | --- |
| silence 300 ms | 16 of 16 | 337 ms | n/a |
| silence 800 ms | 0 of 16 | 818 ms | n/a |
| iPhone recognizer detector, fast | 10 of 16 | 487 ms | 775 ms |
| iPhone recognizer detector, safe | 2 of 16 | 1,450 ms | 1,723 ms |
| smart turn alone, best setting | 9 of 16 | 338 ms | 374 ms |
| policy v2, no transcript vote | 9 of 16 | 434 ms | 471 ms |
| **policy v2 with transcript vote** | **2 of 16** | **435 ms** | **473 ms** |

The soft end came 274 ms after speech (median), so reversible work gets about 160 ms of head start. Both remaining cut-offs were "Actually, wait, make that Thursday", where "wait" sounds finished.

Real speech, smart turn alone, one check with 200 ms of silence, at the 0.5 threshold:

| Speech | n | Pause called complete (cut-off) | Complete called open |
| --- | --- | --- | --- |
| english, all | 873 | 13.8% | 3.0% |
| english, human | 607 | 13.6% | 2.9% |
| english, mid-sentence filler | 117 | 21.9% | 5.7% |
| hindi, all (synthetic) | 148 | 45.3% | 2.4% |
| hindi, mid-sentence filler | 101 | 51.2% | 3.4% |

Smart turn took 110 ms (median) per check on one M1 CPU thread, while a moshi job also ran.

### On the iPhone

The iPhone 15 Plus ran policy v2 on the same 100 turns, with streaming transcripts from the phone's recognizer (`iphone/Bench/TurnBench.swift`). Smart turn there is the full-precision model, converted to Core ML. Swift matched python within 1.4e-6 on smart turn and 1.0e-5 on Silero.

| Policy (hard end at 0.85) | Cut-offs (hesitations) | Hard end after speech, p50 | p90 |
| --- | --- | --- | --- |
| policy v2, no transcript vote | 10 of 16 | 434 ms | 461 ms |
| policy v2, recognizer transcript vote | 3 of 16 | 435 ms | 471 ms |

1. The first phone run cut off 6 of 16. Three were "Hmm," turns: the recognizer gave an empty transcript or "hm". An empty transcript now counts as open, and "hm" is a hanging word.
2. The 3 remaining cut-offs are all "Actually, wait, make that Thursday", as on the mac.
3. Per call on the phone: smart turn 19 ms, Silero 0.1 ms, the recognizer 52 ms per 160 ms of audio (medians). The phone stayed at nominal temperature.
4. The full-precision model scores some pauses differently from the compressed mac model, for example 0.92 against 0.37 on one clip. The mac tables above used the compressed model.

## What you must not change

1. Speaking waits for the hard end. Only reversible work may start at the soft end.
2. A filler never replaces a reply. Fillers play only when the answer is not ready within 300 ms, with probability 0.4, never twice running (`turn/fillers.py`).

## Where to look

| Claim | Source |
| --- | --- |
| synthetic policy results | `experiments/ellie-live/results/turn-policy-2026-12-04.json`, `turn-synthetic-2026-12-04.json` |
| real-speech smart turn results | `results/turn-real-2026-12-04.json` (`pipecat-ai/smart-turn-data-v3.1-test`, shard 0 of 9) |
| iPhone recognizer detector | `results/iphone-bench-2026-12-04.json` |
| policy v2 on the iPhone | `results/iphone-turn-2026-12-04.json`, `iphone/Bench/TurnBench.swift`, `Turn.swift`, `SmartTurn.swift` |
| rules and tests | `turn/policy.py`, `turn/fillers.py`, `turn/test_policy.py` (7 tests) |

## The check

1. **The reader's case.** Run `eval_policy.py`. Policy v2 with the transcript vote must keep cut-offs at 2 of 16 or fewer, with a hard end under 500 ms (median).
2. **The case that must still succeed.** Turns without a hesitation must still end. In the same run, no turn may stay open.
3. **A decoy.** The claim "smart turn does all the work" passes the speed test. The same claim fails the cut-off test: without the transcript vote, cut-offs rise from 2 to 9.

## Done when

1. `pytest turn/test_policy.py` passes.
2. The iPhone app runs policy v2 on live streaming partials, with the numbers measured there. Done on synthetic turns; a live microphone run is still open.

## Out of scope

1. Real recordings of the owner, including Hinglish. The transcript vote here used the true words, not recognizer output.
2. Hindi streaming recognition. The iPhone recognizer is English only.
3. The answering model, and speculative work at the soft end.
