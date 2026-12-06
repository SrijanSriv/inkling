# Ellie voice app for iPhone

## The phone build is frozen

Since 2026-12-05, srijan is using the installed build day to day and gives feedback by speaking it in
conversations. Until srijan says otherwise:

- Do not install, reinstall or relaunch the app on the phone (`devicectl device install app`,
  `devicectl device process launch`, Xcode run). Building on the Mac is fine.
- Do not delete anything from the app's container on the phone.
- Reading is fine: copy `Library/Caches/diag.log` and `Documents/Conversations/<start>/` to read feedback,
  then delete the copies.

The installed build is commit `8c28b9f`, installed 2026-12-06 at srijan's request: 8168f45 with the uhm before answers off by default, under its own switch ("so" on a slow answer stays). Before it, `8168f45`, installed 2026-12-06: ba8a208 plus the latency merge (a per-request timing split in diag.log, Smart Turn's best score in a pause, a silence ceiling of 1600 - 700 x that score with a floor that follows the person's own pauses) and the Pi's fallback-provider timings in the reply line. Before it, `ba8a208` (`b3c3f7b` before the history was rewritten to remove the Pi's address), installed 2026-12-06: 8ece04f plus the slow-answer "so", one switch for all fillers, the barge-in recording fix and "Record the screen too" (see `docs/ellie-live/briefing.md`). Before it, `8ece04f`, installed 2026-12-06 at srijan's request (before that, `508da01`, `544a82c`, `08024da`, `0b74c97`, `b021275`, `7107b8b`, `d4b625c`, `9bb5d32`, `6311bfc`, `8bcfc57`, `c369866`, `75e79bd` and `5aa8e8d`; srijan unfroze the version for
this install; the rules above apply again from here). It is daa2e0a plus the items below. Defaults: Parakeet,
Kokoro + fillers, Apple notes, keep audio on. LFM runs only if srijan picks it in Settings, which starts its 1.1 GB
download. The Pi runs streamed direct mode (#15), per-turn timing (#16), the voice-call prompt (#17) and
gemini-3.1-flash-lite for voice turns (#18), and a second model request when the first is silent for 1.2 s (#19), streamed tool status plus interruption context (#20), and honest per-tool status lines, one-sentence replies and `live-timing.jsonl` (#21), openers (#22), and streamed
sentences, drafts and saved turns (#23), openers said first (#24), draft wait and withdrawn turns (#25), a slow draft racing the turn's own request (#26), and no model fillers in voice app replies (#27). Fixes waiting for the next install go in the list below.

### In the installed build (8ece04f)

- Answers start with "uhm" instead of a hum: Ellie's Kokoro voice cut out of "And um, the thing is", the "uh" held,
  level then rising at the end (205 -> 222 Hz, 0.5 s; `Voice/um-rise.f32`, rebuilt with `make_um_samples.py`).
  srijan picked it by ear from `results/um-choices.m4a` (local): "the hums sound not very natural still". Whisper
  hears it as "Um".
- Settings, Voice: "Start answers with uhm" (on by default). Off, answers start straight away, with no "yeah" in
  its place.

### Earlier, in 508da01

- One hum, level and then rising at its end (200 to 242 Hz, 1.25 s, `Voice/hum-4.f32`), picked by srijan by ear from
  `results/hum-rise-choices.m4a` (local): "when somebody wants to answer something, the hmm rises a little in the end".
  The falling hums 2 and 3 are gone. Same builder (`make_hums.py`), shape change per 10 ms 0.05 against 0.07.
- A failure message (a rate limit) waits for the hum to finish instead of cutting it off.

### Also first installed in 508da01 (2aeb8c3's install put Bench.app on the phone by mistake, not Voice.app)

- "No", "stop", "wait", "hold on" and a few more end a barge-in at once while a voice is still going, even when
  Ellie just said the same word (it used to count as her echo and wait 1.5 s). `startsWithStop` in `Bench/Turn.swift`,
  mirrored and tested in `turn/policy.py`.
- Kokoro's answer speed follows the person's words per second at half strength, within 0.92-1.08 (`matchedSpeed`).
  After 30 s without synthesis, one throwaway word is made while the person talks. On the installed build the first
  piece took 105-129 ms after 3-11 s idle (7 turns); no long-idle turn was in the log, so the warm-up is unmeasured.
- `Voice/Speakable.swift` rewrites written forms Kokoro says wrong (money, units, abbreviations, months, day ranges,
  "~", "1.2M"). `cascade/pron_check.py` round trip through Kokoro and Whisper: 15/28 lines heard as intended before,
  25/28 after.
- Every timing line in diag.log carries the turn's requestId; `../timing/join.py diag.log live-timing.jsonl` joins
  them with the Pi's stages.

### Earlier, in 544a82c

- Answers start with a hum, hums 2 and 3 in turn, picked by srijan by ear from
  `results/starter-choices-2026-12-06.m4a` (local) after "the okay was still weird" (20:41 call) and the stretched
  hums sounded like "huh, mama, mama". Each is Ellie's Kokoro voice rebuilt as a source-filter hum: one fixed
  closed-mouth filter from the most nasal frames, a glottal pulse on a 205 -> 210 -> 170 Hz line, 0.85 s. They are
  bundled as `Voice/hum-2.f32` and `Voice/hum-3.f32` (rebuild with `make_hums.py`). Shape change per 10 ms: 0.06 against
  0.22 to 0.27 for the rejected hums.
- Turns ending on "you", "that", "of", "is", "was", "are" or "me" end after 600 ms when Smart Turn is at 0.9 or more,
  instead of the 1.6 s ceiling: 7 of 12 ceiling turns checked were finished sentences like "how about you", and a
  replay put Smart Turn at 0.95 to 0.99 on 5 of them. Drafts may start on those words too.
- The waiting phrase ("let me think", 3 s with no answer) finishes before the answer: it was cut off in 3 of 4 cases.
- diag.log: Smart Turn's best score at each hard end, and "voice: first piece made in N ms".

### Earlier, in 08024da

- Openers are gone (srijan, 2026-12-06: "Oh okay sounds very weird. No one says like that", replace it with "a dragged
  out okay"). A turn that gets a real answer (`Openers.kind`) starts with one drawn-out "Okaaay," (speed 0.45, 0.82 s),
  then the answer as Gemini writes it; nothing is sent to the Pi as an opener, so Gemini no longer restates the person.
  Other turns get "yeah" to a statement and nothing to a question. If no answer has started 3 s after the turn ended,
  "let me think"; at 8 s one of "one sec", "let me see", "hang on". The hums ("hmm", "umm", "uhhh", "sooo") and the
  1.6x stretch are gone: Kokoro said them as noise. Short phrases are cut out of the middle of "And ... the thing is":
  at the start of Kokoro's audio a lone "okay" got a stray vowel in front ("Um, okay", "I'm okay" in Whisper), cut
  from the middle it was "Okay" in 24 of 24 tries. Fillers cached in `fillers-v7-af_heart`. Clips:
  `results/okay-and-waits-2026-12-06.m4a` (local).

### Earlier, in 0b74c97

- After the 17:54 call ("went really bad"): Gemini wrote its own "Hmm... okay," (copied from openers in history),
  and the phone said the lone "Hmm..." as noise ("Ah, shoot", "Huh?"). The Pi now tells the model not to add
  fillers and strips leading ones from speech and saved history (#27); the phone turns dots into commas and never
  speaks a sentence that is only thinking sounds. "okay what do you think..." got "Yes." as a backchannel: lead-in
  words no longer hide a question. Her own "moment" (from "One moment.") confirmed a barge-in and cut off the AQI
  answer: up to three words that are all hers no longer do. After that Parakeet returned no words for the rest of
  the call with its errors dropped silently; failures are now logged and reset the recognizer (cause not confirmed).

- After the 17:24 call ("doing very well"; openers should be slower than the answer, hums longer, some "coarse"):
  openers at speed 0.7, the first thinking sound stretched 1.6x without changing its pitch (`Openers.ponder`, WSOLA)
  with one 160 ms beat after it, and the answer's first sentence carrying on at 0.85. Kokoro's "Hmmm" spelling was
  the coarse sound (voicing 0.59 against 0.87 for a stretched "Hmm") and is gone. Openers take about 0.5 s each to
  make. Before and after: `results/opener-ponder-2026-12-05.m4a` (local). Fillers cached in `fillers-v6-af_heart`.

- After the 17:01 call (opener "blazing fast", answer "in normal tone"): the opener keeps Kokoro's own commas at
  speed 0.8 and is cut at the end of its last word; the answer's first sentence is synthesized together with the
  opener at 0.9 and cut from the space after it (`VoiceModels.continuation`), so the intonation carries on and the
  join has no silence. srijan picked this by ear from `results/opener-flow-choices-2026-12-05.m4a` (local). It
  replaces the two items below about commas. Fillers cached in `fillers-v5-af_heart`.

- After the 16:53 call (the pauses at commas made openers "very choppy"): openers, fillers and bridges are said
  with their commas taken out, in one breath at Kokoro speed 0.75; captions and the text the backend repeats keep
  the commas. Kokoro's leading 0.4 s of silence is trimmed to 30 ms, so an opener starts sooner. Fillers cached in
  `fillers-breath-af_heart`. The item below about pauses at commas is replaced by this one.

- After the 16:34 call (openers "like you're having an aneurysm"): an opener is said in one piece at Kokoro speed
  0.75, with 280 ms of silence put in at each comma token (Kokoro gives a comma one frame, about 12 ms). Phrase by
  phrase (6311bfc), Whisper heard "Oh, okay, hmm" as "oh I'm okay": each short piece lost 50 ms and its shape, and
  the pitch restarted at every comma. Starts have one thinking sound, never "Ooh" (heard as "Ew"); "Hmm" is said
  as "Hmmm" and stays "Hmm" in the text the backend repeats. Fillers cached in `fillers-paced-af_heart`. Before and
  after: `results/openers-whole-2026-12-05.m4a` (local).

- After the 16:13 call ("too hurried, too quick"): openers said phrase by phrase at Kokoro speed 0.7, so each comma
  gets about 0.4 s of pause (before: "Oh, okay, hmm, I hear you, and" in 1.3 s of sound with one short gap); fillers
  and backchannels at 0.5 (a "hmm" was 0.26 s of sound), cached in `fillers-slow-af_heart`. After an opener with no
  answer yet: "let me see", "um, so", "hmm, how do I put it" or "okay, so", then "hmm"/"umm" 1.5 s after each ends,
  three in all. Before and after: `results/pacing-before-after-2026-12-05.m4a` (local, not committed).
- Words that end a turn while Ellie thinks or speaks, without having counted as the person talking, are ignored as
  her own echo (her "Right." came back as "eight" and got a second reply).
- After an audio interruption the mic restarts when it ends, and failed restarts retry each second for 30 s before
  the conversation fails.
- Saved replies also hear "lee", "eli", "elle" and "ely" as her name ("hi lee how are you" missed).
- Openers now take about 0.55 s each to make; one made at the moment a turn ends starts that much later.


- Speech recognition setting: Parakeet (default) or Apple's on-device SpeechTranscriber (iOS 26, volatile results,
  one analyzer session per turn; its model downloads once and shows as a setup step). diag.log gains, per turn and
  engine, "first words N ms after speech began" and "words last changed N ms after end of speech". Built, not run
  on the phone.
- Voice setting "Kokoro + fillers" (default) or "LFM" (LFM2.5-Audio-1.5B Q4_0 through llama.cpp PR 18641, static,
  Metal; build it with `LFM/build-lfm-ios.sh` before building the app). LFM says the backend's short answers
  (240 characters, two sentences at most) from a fresh context; long answers, failures and thinking sounds stay with
  Kokoro. It does not reply from the person's audio (see the commit). The 1.1 GB download is a setup step with a
  SHA256 check. The bridge ran on the Mac; nothing ran on the phone.
- Fact notes after each turn (writer: Apple's on-device model by default, LFM, or off), in a file with complete data
  protection, deleted when the conversation ends. Nothing reads them yet.
- Apple speech recognition: English (US) or English (India).
- "Keep audio for debugging" (on by default; off saves only transcript.json), and the conversation ends after N
  minutes of silence (3 by default, 0 for never).
- diag.log per turn: the voice engine, whether LFM or Kokoro said the result, LFM first audio, note writer ms and
  notes length.
- Notes prompt asks for third-person notes ("The user's dog is called Miso"). Nothing reads the notes yet.
- diag.log names the turn's requestId on "asking" and "reply", the same id the Pi logs as "live turn timing"
  (`src/live-turns.ts`), so phone and Pi times join per turn.
- With Apple speech recognition, words count as stale after 5 s instead of 1.5 s, and a barge-in waits 4 s for
  words instead of 1.5 s (findings 4 and 5 in `docs/ellie-live/phone-2026-12-05.md`). Values set from those
  conversations, not measured.

- With Apple speech recognition, a turn that had speech asks Apple for its final words (up to 2 s) instead of being
  dropped: in the 12:19 conversation Apple gave no words for 3 of 5 turns, and they were thrown away. The wait ends
  as soon as a final result settles the words (it used to wait the whole 2 s, on every turn).
- The voice goes back to Kokoro once (LFM misrelayed most answers); LFM stays in Settings, marked experimental.

- While Ellie's tools run, the app speaks her status line ("Checking your calendar."), from the Pi (#20).
- After a barge-in, the next request carries what the person heard of the cut-off reply (`heard`), so Ellie knows
  she was stopped.

- A paused barge-in no longer resumes while the person is still talking: it waits for 0.6 s of quiet, and about
  0.8 s of voice while paused confirms the barge-in without words (6cbb99d).
- The moment a turn ends, Ellie says "yeah", "yes" or "right" to a statement and "hmm" or "umm" to a question,
  as srijan asked; the thinking sound then waits 1.8 s (6cbb99d).
- Sentences over 70 characters are spoken clause by clause at their commas, so the voice starts sooner and has no
  gap after a short first sentence (6cbb99d).

- Parakeet's input is evened out first (gain 1x to 6x toward voice peaks of 0.35). In the 14:06 call, two
  questions spoken about 11 dB quieter came back with no words; replayed on the Mac with the gain, both transcribe
  word for word (3b3dae2).
- "Transcript unchanged" waits 3 s for Parakeet instead of 1.5 s: it cut two turns mid-sentence while the person
  was still talking (3b3dae2).
- "yeah", "hmm" and the thinking sounds are plain Kokoro again (7363b70). The trailing-off shape from 3b3dae2
  sounded harsh, "like you're coughing"; openers (docs/ellie-live/openers.md) are the planned replacement.

- With Bluetooth headphones on, Ellie plays through them (A2DP) and the phone's own mic listens. The headset's call
  mic (HFP) sent narrowband audio in two calls at 14:25: nothing above 4 kHz, and Parakeet heard no words even 20 dB
  louder, while whisper heard every one (71556b0).

- Openers (`Openers.swift`, docs/ellie-live/openers.md): when a turn ends, Ellie says the first words of her answer
  at once ("Hmm, if I remember right,"), picked for the kind of turn (fact, yes/no, opinion, sharing), about 55
  phrases, none repeated within 8 turns, with no "hmm,"/"okay," before them (srijan: an opener before the opener); the Pi writes only what comes next (#22). Greetings, thanks, fragments, complaints and
  tool requests get the plain "yeah"/"hmm" instead. Each opener is cut out of a longer sentence so it sounds
  unfinished; one not ready yet is made on the spot (5aa8e8d). Note: the 8f341b7 install failed
  without notice (`devicectl` printed an error and still launched the old build); check for "openers ready" in
  `diag.log` after an install.

- In Ellie mode, the first sentences of an answer are spoken as the Pi writes them, instead of after the whole
  reply (#23); the phone then says only the part of the reply it has not said (75e79bd).
- Drafts (docs/ellie-live/speculation-audit.md, steps B and D): at a soft end (Smart Turn 0.3 or more, no hanging
  word) the phone asks the Pi to start the answer while the person may still be talking. One per turn, on odd turns
  only so the logs compare with and without, within 12 requests a minute shared with real turns, and none for 5
  minutes after a rate limit. The Pi uses a draft only if the words, opener and context match. The 0.3 threshold is
  a starting value: the offline replay on recorded turns (step B) was not run; the logs measure it instead
  ("draft … fired", "dropped", "draft sent", "answer audio … (smart turn; draft sent)").
- Saved replies (`SavedReplies.swift`): a whole turn of small talk (hi, how are you, can you hear me, thanks, bye)
  gets a ready reply at once, and "what time is it" and "what's the date" come from the phone's clock. The Pi
  records the turn without a model call (#23) (75e79bd).

- Openers (after the 15:40 call): a thinking start and a frame in one phrase ("Hmm, okay, the way I understand
  it,"), said at speed 0.8 so they last about 1.5 to 2.8 s; Gemini starts its reply with them and the Pi cuts them
  off (#24). Complaints and corrections get no opener. A draft picks its opener up front, so it no longer needs one
  ready. The "answer audio" log no longer counts the opener.

- After the 15:58 call (no answer for 12 s: Gemini stalled, see #25): openers have at least 6 words (about 2.2 s);
  when an opener ends before the answer starts, "hmm" or "umm" follows at once and every 2.5 s, twice at most; a
  revised turn gets no second opener; "are you broken" gets no opener.

### Waiting for the next install

- (none yet)
