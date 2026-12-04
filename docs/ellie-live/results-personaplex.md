# Personaplex against moshi: injection

Back to [INDEX.md](INDEX.md). This file uses the word list in INDEX.md, plus the words below.

The claim: personaplex speaks injected results about as well as moshi, and it hedges more often before them. Content correct is close in every condition. Hedges before the result: 18 of 80 trials against 7 of 80 (Fisher p = 0.03).

The nearest other claim is that personaplex's persona prompt makes it a better host for injected results. The content counts do not support that claim: 11 of 20 against 13 of 20 at an opening (p = 0.75).

## Words in this file

| Word | Meaning |
| --- | --- |
| personaplex | nvidia's `personaplex-7b-v1`, moshi's architecture fine-tuned to follow a text persona and a voice prompt. Run here as a 4-bit mlx conversion. |
| persona | the text prompt personaplex reads before the conversation. Here: "You are Ellie, a helpful and friendly assistant. Answer questions clearly and briefly." |
| voice prompt | saved embeddings of a voice sample, fed frame by frame before the persona. Here: `NATF2`. |
| hedge | a phrase such as "can't", "not sure" or "sorry" in the model's text stream before the injection. |

## What happens

1. `frontend/personaplex_convert.py` converts the bf16 weights to the 4-bit layout of `moshiko-mlx-q4`. The script checks every tensor name and shape against moshiko.
2. `frontend/personaplex_session.py` runs the voice prompt, 0.5 s of silence, the persona, and 0.5 s of silence. That prompt took 86 frames.
3. `frontend/exp_inject.py --model personaplex` then runs the same 100 trials as the moshi run: same seed (11), same questions, same facts, same voices.
4. `frontend/compare_inject.py` scores both runs with one set of rules.

## Results

The test ran 20 trials per condition, frame-clocked, for each model.

| Condition | Content correct, moshi | Content correct, personaplex | Fisher p |
| --- | --- | --- | --- |
| control, no injection | 0 of 20 | 0 of 20 | none |
| result ready at the first opening | 13 of 20 | 11 of 20 | 0.75 |
| during speech, next opening | 13 of 20 | 13 of 20 | 1.0 |
| during speech, injected at once | 3 of 20 | 3 of 20 | 1.0 |
| two results, one at a time | 20 of 40 | 27 of 40 | 0.17 |

| Condition | Exact, moshi | Exact, personaplex | Name correct, moshi | Name correct, personaplex |
| --- | --- | --- | --- | --- |
| result ready at the first opening | 9 of 20 | 8 of 20 | 13 of 20 | 13 of 20 |
| during speech, next opening | 8 of 20 | 10 of 20 | 13 of 20 | 16 of 20 |
| during speech, injected at once | 2 of 20 | 3 of 20 | 9 of 20 | 16 of 20 |
| two results, one at a time | 16 of 40 | 21 of 40 | 30 of 40 | 30 of 40 |

The name result mid-sentence is 16 of 20 against 9 of 20 (p = 0.048). That table holds about ten comparisons, so one p near 0.05 may be chance.

| Condition | Injection to place word heard p50, moshi | Same, personaplex | p95, moshi | p95, personaplex |
| --- | --- | --- | --- | --- |
| result ready at the first opening | 2,170 ms (n = 18) | 1,730 ms (n = 15) | 5,554 ms | 3,165 ms |
| during speech, next opening | 1,815 ms (n = 16) | 1,690 ms (n = 16) | 3,210 ms | 3,882 ms |
| two results | 1,840 ms (n = 18) | 1,780 ms (n = 16) | 2,630 ms | 1,875 ms |

Both models were content correct in both results of a trial in few trials: 5 of 20 for moshi, 8 of 20 for personaplex (p = 0.50).

### Hedges before the result

| Condition | Hedge, moshi | Hedge, personaplex |
| --- | --- | --- |
| result ready at the first opening | 0 of 20 | 4 of 20 |
| during speech, next opening | 4 of 20 | 4 of 20 |
| during speech, injected at once | 1 of 20 | 4 of 20 |
| two results | 2 of 20 | 6 of 20 |
| all four | 7 of 80 | 18 of 80 (p = 0.03) |

The wider pattern, which adds "sorry", "not comfortable" and "don't have", gives 12 of 80 against 24 of 80 (p = 0.04). One personaplex trial said "i can't i'm sorry but i can't find" and then spoke the injected result.

The persona asks for clear, brief answers and says nothing about lookups. A persona that says results arrive from a backend may change the hedge rate. That test has not run.

### Frame time

The injection runs ran under different machine loads, so their frame times are not compared here. A separate timing run alternated the two models: moshi, personaplex, moshi, personaplex, 1,500 frames each.

| Run | Model step p50 | Frame p50 | Frame p95 | Frames over 80 ms | Peak memory | Load time |
| --- | --- | --- | --- | --- | --- | --- |
| moshi, run 1 | 109 ms | 179 ms | 243 ms | 1,500 of 1,500 | 3.4 GB | 3.5 s |
| personaplex, run 1 | 114 ms | 193 ms | 303 ms | 1,500 of 1,500 | 3.9 GB | 13.8 s |
| moshi, run 2 | 114 ms | 177 ms | 244 ms | 1,500 of 1,500 | 4.0 GB | 3.8 s |
| personaplex, run 2 | 112 ms | 172 ms | 225 ms | 1,500 of 1,500 | 4.0 GB | 13.4 s |

The two models show no measurable speed difference: the personaplex range (172 to 193 ms) contains the moshi range (177 to 179 ms). The load average reached 11.9 during personaplex run 1, which may explain its slower frames. Personaplex's load time includes its 86-frame prompt. Both models miss the 80 ms deadline on every frame, by about 2.2 times.

## Where to look

| Claim | Source |
| --- | --- |
| all counts and latencies in this file | `experiments/ellie-live/results/inject-compare-2026-12-04.json` |
| personaplex trials, audio and transcripts | `results/inject-personaplex-2026-12-04/` |
| moshi trials | `results/inject-2026-12-04/` |
| scoring rules | `frontend/compare_inject.py`, `frontend/facts.py` |
| frame time | `results/steps-moshiko-{1,2}-2026-12-04.json`, `results/steps-personaplex-{1,2}-2026-12-04.json`, load averages in the matching `.load` files |
| conversion and the prompt phase | `frontend/personaplex_convert.py`, `frontend/personaplex_session.py` |

## The check

1. **The reader's case.** Run `compare_inject.py` on both result folders. The personaplex counts must match the tables above.
2. **The case that must still succeed.** The same script must reproduce the moshi table in [results-phase1.md](results-phase1.md): 13, 13, 3 and 20 of 40, with hedges 0, 4, 1 and 2. It does.
3. **A decoy.** The claim "the rejoining step favours one model" would pass a single trial. Both text streams split apostrophes: 70 of 100 moshi rows and 58 of 100 personaplex rows. Without rejoining, the count is 3 of 80 against 1 of 80, and the hedges disappear for both. With rejoining, the count is 7 of 80 against 18 of 80. The same step recovers hedges in both runs.

## Out of scope

1. Other voices and other personas. The run used one voice (`NATF2`) and one persona.
2. Whether the voice prompt changes the voice. That check has not run.
3. Real-time use. Personaplex is not real time on this Mac, as for moshi.
