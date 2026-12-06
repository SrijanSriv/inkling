# Voice app: improvements from the conversations of 2026-12-04

Source: the 5 conversations recorded on the phone after bdce086 was installed (19:04 to 19:42 UTC), and `diag.log`.
3 had words: a 9-minute talk (Gemini mode), a 3-minute counting test (Gemini mode), and a 1.5-minute talk (Ellie mode).
Nothing here is coded yet. The build stays frozen until srijan says otherwise.

## 1. Ellie stops herself while nobody talks (false barge-in)

What the logs show: in the counting test, Ellie was cut off 11 times. Several cuts had peaks just over the floor
(0.138, 0.161, 0.177 against a floor of 0.12), and were followed by "transcript 0 characters", so nobody spoke.
srijan said "what happened i am not counting" and "you didn't count". The echo of her voice peaks at 0.18 to 0.43
(measured earlier), so a floor of 0.12 is too low whenever the 2.5x echo estimate is small.

How:
1. Raise the fixed part of the floor from 0.12 to about 0.25, and keep the 2.5x echo rule.
2. Require speech from the VAD on those frames, not only loudness.
3. After a barge-in, if the turn ends with no words, resume Ellie's reply from the cut sentence instead of dropping it.
4. Log the peak and floor for each frame run so the threshold can be tuned from real data.

## 2. Answers take too long to start

What the logs show: "first reply audio" after the end of speech was 3.7 to 14.7 s in the Gemini talk
(most 5 to 11 s), and 2.3 to 11 s in the counting test. Almost all of it is the model ("reply after" 1.4 to 13.2 s);
the phone adds about 0.3 to 1.5 s. 2 turns hit Gemini's busy error and waited for the retry.

Measured (p50 / p90, from the end of speech):

| Conversation | Turn end noticed | Model answer | First reply audio |
| --- | --- | --- | --- |
| Gemini, long talk (17-25 turns) | 488 ms / 1.6 s | 5.6 s / 9.2 s | 6.9 s / 11.5 s |
| Gemini, counting (15-17 turns) | 461 ms / 1.6 s | 2.1 s / 3.4 s | 3.3 s / 4.2 s |
| Ellie mode (6 turns) | 479 ms / 0.5 s | 3.0 s / 6.2 s | 4.4 s / 7.4 s |

The phone adds about 1 to 1.5 s (turn end plus the first spoken sentence). The rest is the wait for the model's
whole answer. ChatGPT voice usually starts in about 1 to 2 s. One run of each; Gemini's load varied between them.

How (the biggest win is step 1):
1. Stream the reply. The Pi streams the model's output (`stream: true` through `responses()`) and forwards it to the
   phone as server-sent events on `/v1/turn`; Ellie mode streams the agent's final text the same way. The phone
   splits the stream into sentences and sends each to Kokoro as soon as it ends, so she speaks sentence 1 while the
   rest is still being written. Expected: first reply audio near the time to the first sentence (likely 1 to 2 s)
   instead of the time to the whole answer. Barge-in and the "[interrupted]" caption already work per sentence.
2. In direct mode, send no reasoning effort (or the lowest), since `backgroundTuned()` may add thinking time.
3. Play a short filler ("hmm", "let me think") if nothing has arrived after about 1.5 s.
4. On a busy error, retry at once on a second model instead of waiting 1.5 s on the same one.

## 3. "and so on up to fifty": the direct-mode prompt shortens on purpose

What the logs show: asked to count to 50, Gemini said "One, two, three, four, five, and all the way up to fifty".
srijan asked 4 times. The prompt says "one to three short sentences", which wins over the request.

How: change the instruction to "keep answers short unless the person asks for something long, such as counting or a
list; then say all of it". Raise `max_output_tokens` for that case.

## 4. Direct mode says it has no name and no program

What the logs show: "I don't have a personal name", "I'm just a voice assistant", and a vague answer about its own
voice technology.

How: put the assistant's name (`INKLING_NAME`) and a two-line description of the app (on-device speech recognition,
Kokoro voice, Gemini for answers) in the direct-mode instructions.

## 5. Speech recognition mishears names

What the logs show: "Ellie" heard as "ale"/"ali", "Harley-Davidson" as "holiday davidson"/"led evidson",
srijan's name as "sir john", "fifty" as "tilty", "fifteen".

How:
1. Give the recognizer a word list (the assistant's name, the owner's name, recent topic words) if the model supports
   biasing; otherwise fix known names in a small replacement table after recognition.
2. Tell the model in the prompt that the text is a speech transcript and may contain misheard words (it already guessed
   Harley-Davidson well).

## 6. One turn is saved several times in the transcript

What the logs show: "highly", then "highly hello"; "mm good", then 3 longer versions of the same turn. Each revision is
saved as a new line, so the history looks like the person repeated themselves.

How: when a turn is revised before a reply, replace the last person line instead of adding one. Keep only the final
text in the saved transcript and in the history sent to Gemini.

## 7. Noise starts turns that end with no words

What the logs show: 12 "hard end (silence ceiling) ... transcript 0 characters" in about 13 minutes. They cost nothing
visible, but each one flips the orb to "hearing" and can cancel a filler.

How: do not leave "listening" until the recognizer returns at least one word, or until the VAD sees about 300 ms of
speech.

## 8. The unchanged-transcript rule fired while the person may still be talking

What the logs show: one hard end "(transcript unchanged); end of speech 0 ms ago".

How: apply that rule only after at least 300 ms without speech frames.

## 9. Ellie mode switches to Hinglish on her own

What the logs show: in Ellie mode, the first reply mixed Hindi; srijan asked for English only.

How: since replies are spoken by an English voice, add "reply in English" to the microphone turn's voice rules for
live turns, or pick the voice from the reply's language.

## 10. Ellie mode answered about the wrong chat

What the logs show: asked about the group chat, Ellie first described the private chat, then corrected herself.

How: in Ellie mode, give the live turn a short note that group chats are separate memories, or add a recall over group
history for the owner. Check the privacy rules before doing the second.

## Order

1 (false barge-in) and 6 (duplicate lines) first: they break conversations. Then 3 and 4 (prompt text only),
then 2 (streaming), then the rest.
