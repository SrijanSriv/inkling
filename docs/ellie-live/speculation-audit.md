# Audit: drafting the reply while the person speaks

Back to [INDEX.md](INDEX.md). An audit of the plan in `reports/Generating replies while user speaks.md` against the
code that runs today (Pi master c8f8a4f, phone build 5aa8e8d), done at srijan's request before building it.

## The claim

The plan is sound for the 41% of turns that end on the silence ceiling, but it is the second step, not the first.
The first step costs no extra model calls. Ellie mode does not stream its reply to the phone, so every turn waits for
the whole reply. Streaming the first step's text gives every turn a gain. Speculation then adds a gain on
ceiling turns only.

## Facts the audit rests on

| Fact | Number | Source |
| --- | --- | --- |
| Turns ending on the 1.6 s silence ceiling | 31 of 76 (41%) | phone `diag.log`, "hard end" lines, all calls so far |
| Turns ending on Smart Turn | 39 of 76 (51%) | same |
| Turns ending on "transcript unchanged" (speech still going) | 6 of 76 | same |
| Pi time to the whole reply, Ellie mode | p50 2.23 s, p90 3.94 s (58 turns) | same, "reply … after" lines |
| Gemini free tier for gemini-3.1-flash-lite | 15 requests a minute; the 16th fast call got a 429 | 2026-12-05 opener test |
| An opener's length | about 1.0 to 1.6 s | `Openers.swift`, cut lengths on the Mac |

## Findings

1. **Ellie mode does not stream its reply.** `/v1/turn` with `stream: true` sends only `{status}` lines, then the
   whole `{reply}`. The phone then synthesizes the first sentence (0.2 to 0.6 s). The first step of a compact voice
   turn already streams its text on the Pi: room speech reads it through `preparation.text`. Sending that text to the
   phone as `{delta}` lines helps every turn and costs no extra calls. The plan does not mention it.
2. **Streamed text skips the clean-up that runs on the final reply.** `cleanToolReply`, `unsupportedActionClaim`,
   `CLAIMS_ACTION` and `toWhatsApp` run after the model finishes. The first step has no tools, so it cannot act, but
   it can claim an action ("I've set that reminder"). The Pi must hold back any sentence that matches
   `CLAIMS_ACTION` and apply the same text clean-up per sentence before sending it.
3. **Tool safety is already structural.** The compact voice first step is offered no tools at all
   (`requestTools = []` when `voiceDraft`). It returns a reply or `<VOICE_TOOLS>`. The plan's "same tool definitions
   with execution disabled" is not needed and would be worse: it invites function calls. A speculative pass should be
   exactly this first step, and `<VOICE_TOOLS>` is its `needs_tools`.
4. **Openers change what speculation must win.** The first audio is now the opener, said at commit. Speculation
   only has to have the reply ready before the opener ends, about 1.0 to 1.6 s after commit. With a 2.23 s median
   reply, that gap is about 0.6 to 1.2 s today.
5. **The gain is on ceiling turns.** A fire at about 250 ms of silence leads a Smart Turn commit (about 0.45 s) by
   about 0.2 s. It leads a ceiling commit (1.6 s) by about 1.3 s. That is 41% of turns. Speculation does nothing for
   the 6 "transcript unchanged" turns: those end while the person is still talking, so the policy never fires.
6. **The firing rule belongs in `TurnPolicy`, which already has it.** `TurnPolicy` has a `softEnd` phase (Smart Turn
   at or above 0.5) that cancels when speech resumes ("resumed, soft-end work cancelled"). It was built for this.
   Firing on `softEnd`, with the speculative threshold as a `Rules` field, keeps the rule pure and replayable in
   `TurnBench`. The network slot, the caps and the reuse check belong in `VoiceSession`.
7. **Drop the Parakeet EOU trigger.** The app does not use EOU. FluidAudio documents that words spoken after a raw
   EOU are lost until `rearm`, so EOU is not a signal to lean on.
8. **A simpler Pi protocol than a speculative flag plus commit.** The plan has the Pi hold a speculative turn until
   a `commit`. That adds state that can be orphaned. Instead:
   - `POST /v1/draft {draftId, text, opener}` runs the first step outside the owner's queue. It writes no history,
     analytics or drafts. It keeps the result for 30 s and aborts the Gemini stream when the client goes away.
   - The normal `/v1/turn` gains `draftId`. `respond()` uses the stored first-step output if the normalized text,
     the opener and the context version match. Otherwise it runs as now.
   - All saving and clean-up stay in the one normal path, and there is no commit message. The Pi computes the context
     version at both times (history length plus a hash of the memory notes), so the phone never needs it.
9. **The draft input must be built by the same code as the real turn.** Step 0's input is assembled inside
   `respond()` from the chat store, memory and the batch. `/v1/draft` must call one shared function, or the context
   drifts and Gemini's prompt cache misses.
10. **The rate limit is the binding cost, not money.** One real call per turn, a hedge twin after 1.2 s of silence,
    and tool steps already share 15 requests a minute. Start with one fire per turn, not three. Do not hedge drafts.
    Share one ceiling of 12 a minute between real turns and drafts. Pause speculation for 5 minutes after a 429. A
    paid key removes this limit; that is srijan's call.

## Revised build order

| Step | What | Extra model calls | Who gains |
| --- | --- | --- | --- |
| A | Stream the first step's text to the phone in Ellie mode, holding back action claims | none | every turn without tools |
| B | A speculative-fire event in `TurnPolicy`, replayed offline on recorded turns for the fire and reuse rates | none | measurement only |
| C | `/v1/draft` and `draftId` on the Pi, sharing the first-step input with `respond()` | up to 1 per turn | ceiling turns |
| D | The phone's speculation slot, caps and logging, alternating on and off per turn | as C | ceiling turns |

| E | Saved replies on the phone for small talk (below) | none, and one fewer for those turns | greetings and check-ins |

**Saved replies (srijan's question, 2026-12-05).** They work for a narrow set, and only there:

- Greetings and check-ins ("hi", "good evening", "how are you"), "can you hear me" and "are you there", thanks, and
  goodbyes. Calls in the transcripts start with one, so the first turn of a call would answer in about 0.4 s
  instead of 2 to 4 s.
- Each kind gets several variants, picked like openers so none repeats soon. A match must cover the whole turn: "hi,
  what's on my calendar" is not a greeting.
- "What time is it" and "what's the date" are answered from the phone's clock, not saved text.
- Nothing factual, personal or about Ellie's memory is saved. A stale or context-blind answer there is wrong, not
  just slow.
- The Pi still records the turn, so Ellie's history matches what was said. This needs `/v1/turn` to accept an
  already-spoken reply and save it without a model call. Without that, the next answer would not know about it.
- It is not too much: about 6 kinds of 5 to 8 variants each, synthesized once like the fillers, about 2 MB.

The proof stays as the plan says. Report p50 and p90 from the end of speech to the first reply audio (not the
opener), split into Smart Turn and ceiling turns, plus the reuse rate. Keep three counts at zero: speculative audio
played, speculative history writes, and tool runs or stored drafts from speculation.

## Out of scope

- Full-duplex models: the report found Moshi takes the turn at 99 to 100% of mid-sentence pauses.
- Reusing a draft whose words differ (PredGen-style partial acceptance).
- Letting read-only tools run early.

## Where to look

| Claim | Source |
| --- | --- |
| Ellie mode sends only status and the whole reply | `src/live-turns.ts`, `liveServer`, the `body.stream` branch |
| First step has no tools and streams to room speech | `src/agent.ts`, `voiceDraft`, `requestTools`, `preparation.text` |
| Clean-up after the model finishes | `src/agent.ts`, after the step loop: `cleanToolReply`, `unsupportedActionClaim`, `CLAIMS_ACTION` |
| `softEnd` and its cancel on resume | `experiments/ellie-live/iphone/Bench/Turn.swift`, `TurnPolicy.frame` |
| Turn endings and reply times | phone `Library/Caches/diag.log` |
