# The voice frontend on an iPhone 15 Plus

Back to the [main note](INDEX.md). Words follow the main note's word list.

The claim: the iPhone runs the cascade's fast parts with time to spare, and it removes the 2.2 s transcription wait. End-of-turn detection is the remaining weak step. It either cuts hesitations or waits about 1.5 s.

All numbers come from one run on 2026-12-04: iPhone 15 Plus (A16), iOS 27.2.1, fluidaudio 0.18.5, the same 100 synthetic turns as the Mac cascade test. The bench app is `experiments/ellie-live/iphone/`, and the raw results are `experiments/ellie-live/results/iphone-bench-2026-12-04.json`.

## What the bench does

1. The app loads the 100 turns: 0.3 s of silence, the speech, then 2.5 s of silence. 16 turns have a 0.7 s hesitation.
2. The app feeds each turn to parakeet eou, a 120M streaming speech recognizer with an end-of-turn head, in 80 ms steps.
3. The end-of-turn head fires, and the debounce then waits that many milliseconds before confirming the end of the turn.
4. The app records the first confirmed end of turn on the audio clock, the compute time of every step, and the transcript.
5. The app times kokoro (the ANE v3 version) on "Sure, one second." 100 times, after 3 warm-up runs.

## End of turn and transcription

| Variant | Debounce | End after speech, p50 | p90 | p95 | Hesitations cut | No end within 2.5 s | Word error rate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 160 ms | 320 ms | 487 ms | 775 ms | 1,300 ms | 10 of 16 | 2 of 100 | 12.1% |
| 160 ms | 640 ms | 810 ms | 1,130 ms | 1,775 ms | 9 of 16 | 2 of 100 | 12.1% |
| 160 ms | 1,280 ms | 1,450 ms | 1,723 ms | 1,986 ms | 2 of 16 | 7 of 100 | 12.1% |
| 320 ms | 320 ms | 823 ms | 1,233 ms | 1,554 ms | 7 of 16 | 6 of 100 | 8.2% |
| 320 ms | 640 ms | 1,148 ms | 1,610 ms | 1,832 ms | 2 of 16 | 7 of 100 | 8.2% |
| 320 ms | 1,280 ms | 1,770 ms | 2,037 ms | 2,074 ms | 2 of 16 | 19 of 100 | 8.2% |

The "320 ms" variant reports its chunk as 630 ms inside fluidaudio. The table keeps the published name.

Every early end fell inside a hesitation. Turns without a hesitation always ended after their speech.

For comparison, the Mac's 300 ms silence rule ended turns 365 ms after speech (median), and cut 16 of 16 hesitations. Whisper large-v3-turbo had a 9% word error rate on the same turns.

## Compute and memory

1. The 160 ms variant needed 18.7 to 20.4 ms of compute per 80 ms of audio (median). The worst single step took 43 ms.
2. The 320 ms variant computes once per chunk, so most steps cost nothing. Its p95 step took 33 ms.
3. Both variants keep up with live speech, with at least half of each step left idle.
4. The transcript is ready when the end of turn is confirmed. The Mac cascade waited another 2.2 s (median) for whisper.
5. Memory stayed between 75 MB and 331 MB for speech recognition and 149 MB for kokoro.

## Speech output

Kokoro synthesized the whole 1.77 s phrase in 136 ms (median; p90 153 ms, p95 154 ms). The Mac took 359 ms to its first audio for the same phrase, on Metal through pytorch.

## Limits of this run

1. The phone reported "serious" thermal state after the first configuration, and stayed there. Throttled compute makes these times an upper bound, not a typical value.
2. The first load of each model took 54 to 94 s, because it included the download. Later loads took 9 to 10 s.
3. The audio is synthetic macOS speech, fed faster than real time. The end-of-turn times use the model's own audio clock, so feeding speed does not change them.
4. One run, one phone. The hesitation counts have only 16 turns.

## The check

1. **The reader's case.** Rerun the app with `xcrun devicectl device process launch`. The 160 ms, 1,280 ms row must stay near 2 of 16 hesitations cut and a 1.45 s median end.
2. **The case that must still succeed.** No turn without a hesitation may end before its speech ends. This held in all 6 rows.
3. **A decoy.** The claim "a longer debounce fixes end of turn" passes the hesitation count: 2 of 16 at 1,280 ms. That claim fails the delay and the missed ends: 1.45 s median wait, and 7 of 100 turns not ended within 2.5 s.

## What this changes

1. The tandem cascade's voice frontend fits on this phone, with transcription streamed and speech output under 200 ms.
2. End-of-turn detection needs a better signal than silence plus this model's head. The next candidate is a turn model that reads the words, such as smart-turn.
