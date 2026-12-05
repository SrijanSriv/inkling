# Openers: say the first words before the answer exists

Back to [INDEX.md](INDEX.md). srijan's idea from the 14:44 call on 2026-12-05: people start a reply with a stock
phrase ("honestly, what I think is") while they think. Ellie can do the same. The phone says an opener the moment the
turn ends, and Gemini writes the rest of the sentence after it.

## Why

In the 14:44 call (14 turns, phone speaker and mic), the "yeah" played 0.4 to 1.6 s after the end of speech. The
answer's first audio came 2.3 to 4.4 s after it. An opener of 3 to 6 words lasts about 1 to 1.8 s, which covers most
of that gap with words that belong to the answer.

## Prior work

- ConvFill (arXiv 2511.07397): a small on-device model speaks at once, and a large backend model's knowledge is
  streamed into it. Reported first words under 200 ms.
- Micro language models (arXiv 2604.19642): an 8M to 30M model on the device writes the first few words, and a cloud
  model continues the same reply. It names three problems: openers that fit the context, continuity at the handoff,
  and recovery when the opener was wrong.
- Fillers studies (arXiv 2507.22352 and others): natural fillers improve perceived response time at 4.0 and 6.5 s of
  delay. Simple fillers used too often can make an agent seem less intelligent (Jeong et al., 2019).

Ellie has no usable on-device model (LFM said wrong things; Apple's model is not on an A16). So the phone picks from a
phrase bank by rule, and Gemini is told what was already said.

## Test on 2026-12-05 (gemini-3.1-flash-lite, from the Pi)

Two rounds on srijan's 12 turns from the call plus 14 general questions. Round 2 used the design below (26 turns,
17 with an opener). Read by hand:

| Turn kind | Turns | Joins that read as one natural reply |
| --- | --- | --- |
| Fact question | 6 | 6 |
| Opinion or advice | 2 | 2 |
| Yes/no question | 2 | 2 |
| Sharing (a statement) | 7 | 4 |

- Gemini never repeated the opener (0 of 17) and never contradicted it.
- Sharing frames that judge ("that makes sense, and") misfit statements that are not claims ("i just finished
  reading dune"). Starts doubled twice ("Yeah, yeah, I mean"): the start and the frame must not share a word.
- Time to Gemini's first words was 0.65 to 3.8 s, the same as without an opener. The opener hides the wait; it does
  not shorten it.
- The free tier allows 15 requests a minute for this model. Round 1 hit that limit at 16 calls in a row.

## Design

1. **Kinds of turn**, from the transcript, by rule: fact question, yes/no question, opinion or advice, sharing, and
   none. None covers greetings, thanks, fragments ("i think i'm gonna"), complaints and corrections ("you missed
   that"), and tool requests (those already speak a status line). None gets only the short "yeah"/"hmm".
2. **Openers are built from parts**: a start ("Hmm,", "Okay,", "Right,", "Well,", "Oh,", "So,") and a frame that fits
   the kind ("so from what I know,", "honestly, what I think is", "the way I see it,"). About 6 starts and 8 to 12
   frames per kind give well over a hundred openers. A frame is not reused within the last 5 turns.
3. **The bank comes from real speech**, not invention. srijan's own openers in this session: "honestly, I think",
   "I think what I'm going to do is", "so yeah", "I feel like", "I'm not sure", "okay, so". Spoken-English corpora
   list the common discourse markers ("I mean", "you know", "well", "so", "actually", "basically").
4. **The phone keeps the next opener of each kind synthesized ahead**, so it plays at once and the bank can be large.
   Kokoro returns each sound's length (`predictedDurations`), so an opener can be cut out of a longer carrier
   sentence at a word boundary. It then keeps a rising, unfinished tone instead of a final fall.
5. **The request carries the opener** to the Pi (`opener`), and the voice prompt adds: "Your spoken reply has already
   started out loud with exactly: '…'. Write only the words that come next. Do not repeat or contradict them."
6. **Recovery**: if the reply starts with the opener anyway, the phone drops the repeated words before speaking.

## Changes after the 15:40 call (2026-12-05)

The 15:40 call (12 turns) showed two faults, measured on the recording:

1. Silence after an opener: 1.1 to 3.3 s on turns without a ready draft, 0.5 and 0.95 s with one. Gemini's answer
   comes 2 to 4 s after the end of speech, and the old openers lasted 0.3 to 1.5 s. A pause after half a sentence
   sounds like a stall.
2. Writing only "what comes next" bent the answers: "I feel like I'm sorry, I misunderstood", "Okay, so what I'm
   hearing is my bad", "Thinking about it, Euler's number is actually larger… wait, that's not right".

srijan's design, built in #24 and the phone build after 75e79bd:

- Gemini starts its reply with the opener's exact words, and the Pi cuts them off (`afterOpener`). On the Pi, 6 of 6
  test replies started with the opener and read as one sentence; "which is bigger" came out right.
- An opener is a thinking start ("Hmm,", "Ooh, okay,") and a frame, said as one phrase at Kokoro speed 0.8: 1.4 to
  2.8 s on the Mac (12 openers), all transcribed word for word by whisper. Starts and frames share no word.
- Complaints and corrections ("I said", "do it again", "are you waiting") get no opener.

## Open questions

- Whether the carrier cut sounds better than a phrase synthesized on its own: needs a listen on the phone.
- Whether rules pick the kind well enough on real calls; the misses above were all in the sharing kind.

## Where to look

| Claim | Source |
| --- | --- |
| Gap between "yeah" and the answer | phone `diag.log`, lines "backchannel" and "first reply audio", 14:44 call |
| Round 2 results | `experiments/ellie-live/results/openers-2026-12-05.jsonl` (gitignored) |
| Kokoro sound lengths | FluidAudio `KokoroAneSynthesisResult.predictedDurations` |
