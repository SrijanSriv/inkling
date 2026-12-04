# Ellie voice app for iPhone

## The phone build is frozen

Since 2026-12-05, srijan is using the installed build day to day and gives feedback by speaking it in
conversations. Until srijan says otherwise:

- Do not install, reinstall or relaunch the app on the phone (`devicectl device install app`,
  `devicectl device process launch`, Xcode run). Building on the Mac is fine.
- Do not delete anything from the app's container on the phone.
- Reading is fine: copy `Library/Caches/diag.log` and `Documents/Conversations/<start>/` to read feedback,
  then delete the copies.

The installed build is commit `bdce086` ("Stop Ellie answering her own echo"), installed 2026-12-04 17:58 UTC.
Fixes waiting for the next install go in the list below, so they ship together when srijan asks.

### Waiting for the next install

- (none yet)
