# Ellie voice app for iPhone

## The phone build is frozen

Since 2026-12-05, srijan is using the installed build day to day and gives feedback by speaking it in
conversations. Until srijan says otherwise:

- Do not install, reinstall or relaunch the app on the phone (`devicectl device install app`,
  `devicectl device process launch`, Xcode run). Building on the Mac is fine.
- Do not delete anything from the app's container on the phone.
- Reading is fine: copy `Library/Caches/diag.log` and `Documents/Conversations/<start>/` to read feedback,
  then delete the copies.

The installed build is commit `daa2e0a` ("Keep debugging audio on by default"), installed 2026-12-05 at srijan's
request. It includes a800d5e and f3ec940. Defaults: Parakeet, Kokoro + fillers, Apple notes, keep audio on. LFM runs
only if srijan picks it in Settings, which starts its 1.1 GB download. Streamed direct mode still needs the matching
`src/live-turns.ts` on the Pi (srijan's yes to merge and deploy); until then the phone falls back to whole replies.
Fixes waiting for the next install go in the list below, so they ship together when srijan asks.

### In the installed build (daa2e0a)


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

### Waiting for the next install

- diag.log names the turn's requestId on "asking" and "reply", the same id the Pi logs as "live turn timing"
  (`src/live-turns.ts`), so phone and Pi times join per turn.
- With Apple speech recognition, words count as stale after 5 s instead of 1.5 s, and a barge-in waits 4 s for
  words instead of 1.5 s (findings 4 and 5 in `docs/ellie-live/phone-2026-12-05.md`). Values set from those
  conversations, not measured. Built on the Mac.
