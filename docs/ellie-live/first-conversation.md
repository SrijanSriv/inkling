# The first real conversation with the iPhone voice app

Back to [INDEX.md](INDEX.md). This file uses the word list in INDEX.md, plus the words below.

The claim: the voice app's biggest fault is a false barge-in. The app's own speech, heard back through the microphone, stopped ellie mid-reply in 3 of 8 replies. The person asked about the stops twice.

The nearest other claim is that the person spoke over ellie. The microphone levels rule that out. At each false stop, the microphone peak stayed at 0.005 to 0.119. The person's own speech peaked at 0.31 to 0.78.

## Words in this file

| Word | Meaning |
| --- | --- |
| barge-in | the app stops ellie's speech because it heard the person start talking. |
| false barge-in | a barge-in with no person speaking. |
| direct mode | the app's setting that sends each turn, with the conversation so far, to gemini through the pi. Ellie's tools and memory are left out. |
| diagnostic log | `Library/Caches/diag.log` on the phone: phase changes, requests, replies and microphone levels every 2 s. |

## What happened

The conversation ran on 2026-12-04 at 17:02 UTC, for 148 s, in direct mode, on the phone's loudspeaker. The person asked 10 questions.

1. Ellie gave 8 replies. Three replies stopped early with no one speaking.
2. The person asked "did you get interrupted?" after the first stop, and "why did you stop?" after the third.
3. Gemini answered with made-up reasons: "I was just taking a brief pause", and "twenty seemed like a good place to pause".
4. Two of 10 questions failed with gemini's 503 "high demand" error. The app read the raw error, JSON included, aloud for about 13 s.
5. Two turns ended before the person finished: "can you tell me about" and "did you get interrupted", before the added "right". Both times the app revised the turn, so no words were lost.

## What works

1. Turn-taking held for 8 of 10 turns, and both early ends were repaired by a revision.
2. Speech recognition got 9 of 10 turns right. One error: "count till ten" became "counter ten".
3. The backend answered in 2.9 s at the median (8 answers, 1.4 to 6.3 s).
4. A real barge-in worked once: the person spoke over ellie, and ellie stopped.
5. Every failure was reported as a failure, and nothing claimed a result that did not exist.

## What is wrong

| Problem | Evidence | Count |
| --- | --- | --- |
| false barge-in on ellie's own voice | phase went from speaking to hearing at mic peaks 0.005 to 0.119 | 3 of 8 replies |
| gemini invents reasons for a stop | history sends ellie's full reply text, including the part never played | 2 of 2 questions about stops |
| a 503 is read aloud as raw JSON | 13 s of speech, with no automatic retry | 2 of 10 questions |
| turn ends on an open word | "about" is missing from the hanging-word list | 1 of 10 turns |
| audio engine stops at start | "engine running false" 1 s after a configuration change | 4 of the 7 sessions in the log |
| a session heard speech but sent no turn | 42 s, 20 hearing phases, 0 requests | 1 of the 7 sessions in the log |

## Why it happens

1. **False barge-in.** The app stops ellie after 3 voice frames, about 96 ms, with Silero at 0.5 or more. Echo cancellation is on (`.voiceChat`), but the loudspeaker leaks enough of ellie's voice to pass that bar.
2. **Invented reasons.** The app keeps ellie's whole reply as a caption, whether it played or not. Gemini reads that caption as said, so it believes it reached twenty.
3. **Spoken JSON.** `EllieError.spoken` wraps the server's error text unchanged, and the 503 text holds the raw JSON.
4. **Early end on "about".** The hanging-word list holds 48 words. "about", "from", "into", "than" and "me" are missing.
5. **Engine stops.** The session starts the engine, then iOS changes the route. A restart after that change sometimes fails. The log records the failure but no second restart.

## What to do

Stop the false barge-ins first. They cause the stops, the person's confusion, and the invented answers.

1. While ellie speaks, require about 300 ms of speech instead of 96 ms before a barge-in.
2. While ellie speaks, also require the microphone level to exceed a floor set from ellie's own playback level.
3. When a barge-in does happen, cut ellie's caption at the last word played, and mark it as interrupted.

## Why this action

The longer run and the level floor separate the two cases in this log: false stops peaked at 0.119 or less, and the person at 0.31 or more. The caption cut makes the backend's view match what the person heard. A longer run alone would still let loud echo through.

## What you must not change

1. A real barge-in must still stop ellie within about half a second.
2. Failures must still be spoken as failures. Only the wording gets shorter.

## Other fixes, in order

1. Retry a gemini 503 once before failing, and say "Gemini is busy, try again in a moment" instead of the JSON.
2. Add "about", "from", "into", "than", "me" and "you" to the hanging-word list, on the phone and in `turn/policy.py`.
3. Restart the audio engine again when it stops after a configuration change.
4. Log the end of speech and the first audio played, so a later conversation gives the true end-to-end time.

## Where to look

| Claim | Source |
| --- | --- |
| phases, requests, replies and microphone levels | the phone's `diag.log`, 17:02:14 to 17:04:43 |
| turns, texts and reply times | the phone's `Documents/Conversations/2026-12-04T17-02-14Z/transcript.json` |
| barge-in rule | `iphone/Voice/VoiceSession.swift`, `if speechRun == 3 { self.personSpoke() }` |
| captions sent as history | `iphone/Voice/Ellie.swift`, the `history` field |
| hanging words | `turn/policy.py`, `iphone/Bench/Turn.swift` |
| engine start | `iphone/Voice/VoiceSession.swift`, audio session setup |

## The check

1. **The reader's case.** Play a 10 s reply on the loudspeaker with nobody speaking. Ellie must finish it in 5 of 5 tries.
2. **The case that must still succeed.** Speak over a long reply. Ellie must stop within about half a second in 5 of 5 tries.
3. **A decoy.** Turning echo cancellation off and on again would pass a quiet room, where the echo is weak. That fix fails a loud loudspeaker test, where the echo leaks through either way.

## Out of scope

1. Ellie mode with tools and memory. This conversation used direct mode.
2. Headphones and Bluetooth, where the echo path differs.
3. Hindi and Hinglish speech.
