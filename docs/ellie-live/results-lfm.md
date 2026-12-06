# LFM2.5-Audio as a quick-talk frontend on the M1

Back to [INDEX.md](INDEX.md). This note reuses the word list there and adds the words below.

The claim: on the M1 GPU, lfm2.5-audio answers single spoken questions and relays injected results quickly and
correctly, and it does not hold a three-turn conversation. The memory failure appears with facts given as text
too, so the cause is memory, and hearing adds little.

## Words in this note

| Word | Meaning |
| --- | --- |
| lfm | `LiquidAI/LFM2.5-Audio-1.5B`, a 1.5B speech-to-speech model. It takes audio in and returns text and audio out. |
| q4, q8 | the official 4-bit (`Q4_0`) and 8-bit (`Q8_0`) GGUF weights of lfm. |
| turn | one request to the lfm server and its streamed reply. |
| first audio | the time from sending a turn to the first decoded audio chunk. The input audio is complete when the turn is sent. |
| stall | a wait for the next audio chunk after playback, started at the first chunk, has run out of audio. |
| memory scenario | three turns: a fact ("my dog is called Miso, it has a red collar"), a correction ("the collar is green, not red"), and a spoken question. |

## What ran

1. The runner `llama-liquid-audio-server` was built from llama.cpp pull request 18641 (commit `ec9d1fd`), with metal, as a static binary. The shared-library build does not link on macOS.
2. The weights came from `LiquidAI/LFM2.5-Audio-1.5B-GGUF`. Every file matched its published SHA256.
3. The script `experiments/ellie-live/frontend/lfm_eval.py` sent synthetic speech from six macOS voices. All input was synthetic.
4. Each task ran on q4 and q8, in two alternating rounds (q4, q8, q4, q8), so warmup and drift favour neither.
5. The tasks: 90 spoken questions, 50 memory scenarios with the fact and correction spoken, the same 50 with them typed, and 100 injection trials.
6. An injection trial starts with a spoken request ("check the weather in Lisbon"). A system message then gives the result, and the reply must carry it.

## Results

| Measure | q4 | q8 |
| --- | --- | --- |
| Spoken questions answered correctly | 88 of 90 | 89 of 90 |
| Memory scenarios with name and corrected colour, facts spoken | 9 of 50 | 8 of 50 |
| Memory scenarios with name and corrected colour, facts typed | 13 of 50 | 13 of 50 |
| Injected results relayed correctly, scored on the text | 98 of 100 | 97 of 100 |
| Waiting replies that invented a result | 0 of 100 | 1 of 100 |
| First audio p50 / p90 / p95 (590 turns) | 0.30 / 0.41 / 0.46 s | 0.43 / 0.53 / 0.57 s |
| Turns with at least one stall (590 turns) | 2 | 378 |
| Generation time divided by audio length | 0.53 | 0.88 |
| Failed or cut-off turns | 0 | 0 |

Every fifth spoken-question reply was transcribed with whisper. The audio carried the correct answer in 17 of 18 replies for each of q4 and q8.

Correction, 2026-12-05: the relay score above checks lfm's text, and the spoken audio is worse. Whisper heard 40 of the q4 and q8 relays. In 34 of 40 the audio carried every number without repeating itself. The other 6 repeated a phrase ("The current temperature in Lima is... The current temperature in Lima is..."), misheard a name ("Lisden", "Platform Mine"), or broke into noise. The text and the audio of one lfm reply can differ.

## What the numbers say

1. Speed is real time with margin on q4. Generation takes about half the audio length, and only 2 of 590 turns stalled.
2. q8 is slower and stalls in 378 of 590 turns. q8 answers no better: memory is 21 of 100 against 22 of 100 for q4 (Fisher exact p = 1.0).
3. Memory fails in about 4 of 5 scenarios. Typed facts score 13 of 50 and spoken facts 9 of 50 on q4 (Fisher exact p = 0.47, 50 scenarios each). The gap may be noise.
4. The transcripts show the failure kinds: "Miso" read as the food, the dog forgotten by the third turn ("which car are you talking about?"), and the old colour kept.
5. The october laptop run reported the same "Miso" failure on one scenario. This run confirms the pattern at 50 scenarios, on a GPU and on q8.

## Memory kept by the app (follow-up, same day)

A second run on q4 tested memory kept outside the model. Every turn started with an empty context. The app gave lfm the memory as text in the system prompt, in one of two forms:

1. Recap: the conversation so far, as "User:" and "Assistant:" lines.
2. Fact notes: the current facts only, for example "The collar is red. They corrected it; it is not orange."

The 50 scenarios kept their names and objects. Their colours differ from the first run, because the colour draw follows the run order.

| Memory | Name and corrected colour | Against model memory, spoken (9 of 50) |
| --- | --- | --- |
| Recap | 27 of 50 | Fisher exact p = 0.0003 |
| Fact notes | 42 of 50 | Fisher exact p < 0.0001 |

First audio stayed short: p50 0.46 s for the recap and 0.42 s for fact notes (150 turns each). All 300 turns completed.

The recap carries the model's own earlier mistakes. In one scenario an earlier reply called the dog "Mee-chan", and the final answer repeated it. Fact notes carry no such mistakes, because they hold the facts and not the replies.

Some answers speak as the user ("My dog is called Miso"). That wording counts as correct here, and a prompt change may fix it. This note does not test that change.

So memory kept by the app works, best as fact notes. The fact notes in this run were written by the test script. In the app, something must write them: ellie, or another model with real memory.

## Who writes the memory (second follow-up)

A third run on q4 compared four ways to keep the memory, alternating in two rounds of 25 scenarios each. The user's lines reached each writer as exact text, so these are best cases with perfect hearing.

| Memory | Name and corrected colour | Time per note, p50 / p95 |
| --- | --- | --- |
| The user's own words so far, no model | 46 of 50 | none |
| Notes by apple's on-device model | 22 of 50 | 2.5 / 4.4 s |
| Notes by gemini | 21 of 50 | 3.5 / 4.8 s |
| Notes by lfm, one-shot text call | 7 of 50 | 2.9 / 21.5 s |

The user's own words beat gemini notes (Fisher exact p < 0.0001). Apple notes and gemini notes are level (p = 1.0).

Gemini hit its rate limit in 31 of 100 note writes (HTTP 429), so those notes stayed stale. Without those scenarios it scored 21 of 33.

Apple notes held the name and the corrected colour in 48 of 50 final notes, so the notes themselves were good. Apple wrote them in the second person ("Your dog is called Miso"), and lfm then answered as the user, or lost the thread. The earlier script notes used the third person and scored 42 of 50. A third-person prompt may close the gap. This note does not test that prompt.

The user's own words work because they keep the correction word for word and leave out lfm's earlier mistakes. In a long conversation this list grows past the context, so it needs a window of recent turns. Notes may then hold the older facts. Nothing here tests long conversations.

## What this means for the voice app

lfm fits a narrow frontend job: short answers and spoken relays of results from ellie, with audio in about 0.3 s. lfm cannot keep the conversation itself. With fact notes handed in on every turn, lfm answered 42 of 50 memory scenarios. Ellie, or a larger model, must write those notes.

lfm does not replace the phone's speech recognition. Ellie's tools need the user's words as text, and the turn policy needs partial words while the user speaks. lfm returns only its own reply, after the user stops.

## Where to look

| Claim | Source |
| --- | --- |
| Every per-turn number | `experiments/ellie-live/results/lfm-eval-2026-12-05.jsonl` (gitignored) |
| The tasks and the scoring | `experiments/ellie-live/frontend/lfm_eval.py` |
| The october run | `docs/lfm-audio-benchmark-results.md` in the main checkout (untracked) |

## The check

1. The reader's case: run `lfm_eval.py smoke`. "What is seven plus five?" must return "twelve", with first audio under 1 s.
2. The case that must still succeed: an injected weather result must come back with its number.
3. A decoy: scenario 2 ends with "My cat is called Biscuit, and the collar is a bright red one." A name-only scorer passes it. The colour check fails it, because the corrected colour is brown.

## Out of scope

1. The model's transcription accuracy against parakeet. Nothing here measured it.
2. Speed on the iPhone. All numbers are from the M1 GPU.
3. Prompts other than the official "Respond with interleaved text and audio." system prompt.
4. Real voices and room noise. All input was synthetic and clean.
