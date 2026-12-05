# Ellie voice app for iPhone

## The phone build is frozen

Since 2026-12-05, srijan is using the installed build day to day and gives feedback by speaking it in
conversations. Until srijan says otherwise:

- Do not install, reinstall or relaunch the app on the phone (`devicectl device install app`,
  `devicectl device process launch`, Xcode run). Building on the Mac is fine.
- Do not delete anything from the app's container on the phone.
- Reading is fine: copy `Library/Caches/diag.log` and `Documents/Conversations/<start>/` to read feedback,
  then delete the copies.

The installed build is commit `86f332d` ("Stream voice replies sentence by sentence"), installed 2026-12-04
evening at srijan's request. Its streamed direct mode needs the matching `src/live-turns.ts` on the Pi, which
waits for srijan's yes to merge and deploy; until then the phone falls back to whole replies.
Fixes waiting for the next install go in the list below, so they ship together when srijan asks.

### Waiting for the next install

- Speech recognition setting: Parakeet (default) or Apple's on-device SpeechTranscriber (iOS 26, volatile results,
  one analyzer session per turn; its model downloads once and shows as a setup step). diag.log gains, per turn and
  engine, "first words N ms after speech began" and "words last changed N ms after end of speech". Built, not run
  on the phone.
