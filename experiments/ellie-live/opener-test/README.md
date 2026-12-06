# Opener test

Two questions from the openers research (`reports/Natural openers for spoken replies.md`, 2026-12-06):

1. Does Gemini start its reply with words the phone chose?
2. Do listeners hear chosen openers as more natural than none, and the sparse rule as better than the old bank?

## 1. Forced reply start (done, 2026-12-06)

`prefill_test.py`, gemini-3.5-flash-lite, the voice prompt of `src/live-turns.ts`, 12 questions, one call every 5 s.

| Method | Fit | Notes |
| --- | --- | --- |
| instruction in the user turn (what the Pi sends today) | 12 of 12 | median 858 ms to the whole reply |
| true prefill, OpenAI-compatible endpoint (request ends with an assistant turn) | 0 of 12 | HTTP 400 "Requests ending with a model turn are not supported." |
| true prefill, native generateContent (contents end with a model turn) | 0 of 12 | the same 400 |

Generating the listening test's replies added 63 more forced starts (47 old-bank, 16 sparse): 63 of 63 started with
the exact words. True prefill is not available on Gemini; the instruction works.

## 2. Blind listening test

- `sessions.py`: 8 conversations of 6 turns, topics from the real calls, reworded (no one's words or data).
- `make_stimuli.py gen`: Gemini replies in three conditions. A: no opener. B: the old bank (7107b8b), an opener on
  every turn with a kind (47 of 48). C: sparse, facts and opinions only, at most one turn in three, never twice in a
  session (16 of 48). B and C reuse A's history and A's reply where they have no opener.
- `make_stimuli.py synth`: Kokoro af_heart at speed 1.05, sentence by sentence, the phone's "uhm" first on every reply,
  the person in am_michael, every clip at the same loudness.
- `build_test.py build`: 52 single-reply trials (all 16 A-C, all 16 B-C, 20 of the A-B), 5 decoys, 8 swapped repeats,
  then 12 whole-conversation trials. `build_test.py serve` serves it at http://localhost:8765; answers save after
  every pick to `answers.json`, so it can stop and resume.
- `score.py`: wins per comparison, exact binomial tests with Holm's correction for the six tests, Bradley-Terry
  strengths, and the decoy and repeat checks.

Clips, texts and answers stay in `../results/opener-test/` (gitignored).

One listener with 16 to 20 trials per comparison can only show a large preference: about 13 of 16 decided picks are
needed for p < 0.05 before correction. More listeners on the same page add power.
