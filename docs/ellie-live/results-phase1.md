# Phase 1 results in full

Back to the [main note](INDEX.md). Words follow the main note's word list. Every table comes from `experiments/ellie-live/results/` on 2026-12-04.

## Moshi frame time

The test ran 4,500 frames of silence-padded input through one moshi session. The session failed at frame 4,096 in both runs.

| Run | Load average | Model step p50 | Model step p95 | Frame p50 | Frame p90 | Frame p95 | Frames over the deadline |
| --- | --- | --- | --- | --- | --- | --- | --- |
| busy (17:30) | 10 to 11 | 135 ms | 275 ms | 203 ms | 359 ms | 433 ms | 4,096 of 4,096 |
| quieter (18:52) | 3 to 8 | 127 ms | 159 ms | 184 ms | 241 ms | 281 ms | 4,096 of 4,096 |

Other applications ran during both runs, so these numbers vary with load. The verdict does not vary: no frame met the deadline. Peak memory was 2.9 GB. A warm model load took 3.8 s.

Source: `moshi-steps-2026-12-04.json`, `moshi-steps-2026-12-04b.json`.

## Injection

The test ran 20 trials per condition, seed 11, four synthetic voices. Moshi ran frame-clocked, so wall time does not affect these rates.

| Condition | Content correct | Exact | Name correct | Wait for opening p50 | Injection to place word heard p50 | p95 |
| --- | --- | --- | --- | --- | --- | --- |
| control, no injection | 0 of 20 | 0 of 20 | 0 of 20 | none | none | none |
| result ready at the first opening | 13 of 20 | 9 of 20 | 13 of 20 | 60 ms | 2,170 ms | 5,554 ms |
| result arrives during speech, spoken at the next opening | 13 of 20 | 8 of 20 | 13 of 20 | 5,131 ms | 1,815 ms | 3,210 ms |
| result arrives during speech, injected at once | 3 of 20 | 2 of 20 | 9 of 20 | 24 ms | 1,675 ms | 6,430 ms |
| two results, one at a time | 20 of 40 results | 16 of 40 | 30 of 40 | 1,473 ms | 1,840 ms | 2,631 ms |

In the two-results condition, both results were content correct in 5 of 20 trials. Speech order could be checked in 3 trials, where both results were placed. Order matched delivery in 3 of 3.

Waiting for an opening during speech took 5.1 s at the median. Injecting at once removed that wait, but the user's speech overlapped the injected result in 20 of 20 trials.

### Hedges before the result

Moshi's text stream splits apostrophes into their own tokens ("can 't"). After rejoining them, a pattern counted "can't", "cannot", "don't know", "not sure" and "unable" before the injection.

| Condition | Hedge before the result |
| --- | --- |
| result ready at the first opening | 0 of 20 |
| during speech, next opening | 4 of 20 |
| during speech, at once | 1 of 20 |
| two results | 2 of 20 |

A wider pattern also adds "sorry", "not comfortable" and "don't have".

That wider pattern counts 12 of 80. An earlier count of 0 of 100 was wrong, because that pattern missed the split apostrophes.

### Where the errors come from

1. The text stream always holds the forced tokens, because the sampler returns them directly.
2. Whisper read kokoro's version of the same sentence correctly in 3 of 3 pairs. Whisper dropped digits from moshi's version in 3 of 3 pairs.
3. Moshi sometimes contradicts the result afterwards, for example "I don't have any information on that".

These three facts point at moshi's audio for forced tokens, especially mid-sentence. Three pairs is a small sample.

Source: `inject-2026-12-04/results.json`, `listening/`.

## Turn-taking

The test is a synthetic subset in the style of full-duplex-bench v1. The scores are not comparable with published full-duplex-bench numbers.

| Task | Result | n |
| --- | --- | --- |
| pause: moshi speaks during a 1.5 s hesitation | 19 of 25 | 25 |
| respond: onset after the question ends, p50 | -190 ms | 24 |
| respond: onset, p90 | 748 ms | 24 |
| respond: moshi started before the question ended | 14 of 24 | 24 |
| interrupt: moshi stopped sooner than without the interruption | 10 of 22 | 22 |
| mm-hmm: moshi kept talking | 6 of 24 | 24 |

The pause count includes short sounds such as "mm", so 19 of 25 may overstate turn-taking.

The interrupt and mm-hmm rows do not measure what their names say. Without any interruption, moshi stopped within 400 ms (median) of the same moment anyway. A valid test must cut in during a long answer.

Source: `turns-2026-12-04/results.json`.

## Cascade voice layer

The test ran 100 synthetic turns: 25 sentences, 4 voices, 16 turns with a 0.7 s hesitation. Speech recognition and speech output were warm.

| Stage | p50 | p90 | p95 |
| --- | --- | --- | --- |
| end of turn detected, 300 ms silence rule | 365 ms | n/a | n/a |
| final speech recognition, whisper large-v3-turbo, Metal | 2,194 ms | 2,639 ms | 2,779 ms |
| first audio from kokoro, "Sure, one second." | 359 ms | 580 ms | 735 ms |
| total before any language model, 300 ms rule | 2,941 ms | n/a | n/a |
| total before any language model, 500 ms rule | 3,133 ms | n/a | n/a |

Word error rate averaged 9% (median 0%). Both silence rules ended all 16 hesitation turns too early. Speech recognition ran while other applications loaded the machine, so its time may be high.

Source: `cascade-2026-12-04.json`.

## Lead-in test

The test forced "Okay, I have it." before each result. It used the same seed and prompts as the injection run, 20 trials per condition.

| Condition | Content correct, no lead-in | Content correct, lead-in | Fisher p | Place word heard p50, no lead-in | with lead-in |
| --- | --- | --- | --- | --- | --- |
| result ready at the first opening | 13 of 20 | 9 of 20 | 0.34 | 2,170 ms | 3,320 ms |
| during speech, next opening | 13 of 20 | 10 of 20 | 0.52 | 1,820 ms | 3,120 ms |
| during speech, at once | 3 of 20 | 4 of 20 | 1.0 | 1,740 ms | 3,080 ms |

The lead-in did not improve content accuracy in any condition. The differences are within noise at 20 trials. The lead-in added about 1.2 s before the place word.

A hedge before the result still happened with the lead-in. One trial said "i'm sorry i'm not sure okay i have it farah is waiting at meath room six five nine".

Source: `leadin-2026-12-04/results.json`, `leadin-2026-12-04.log`.
