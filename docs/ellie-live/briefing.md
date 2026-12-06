# Ellie Live: a briefing for a new session

Back to [INDEX.md](INDEX.md). Written 2026-12-06 for a session that is new to this work. It says what Ellie Live is,
where everything lives, what state it is in, and the rules for touching it. Read this first, then the files it
points to.

## What it is

Ellie Live is a spoken, phone-call-like way to talk to ellie (inkling, the WhatsApp assistant in this repo).

1. An iPhone app, "Ellie" (bundle id `local.ellielive.voice`, target `Voice`), does all the speech work on the phone:
   microphone with echo cancellation, voice detection (Silero), turn end (Smart Turn plus word rules), speech
   recognition (Parakeet), and the voice (Kokoro, `af_heart`).
2. Each finished turn goes over Tailscale to inkling on the Raspberry Pi 5, which answers with Gemini
   (gemini-3.1-flash-lite for voice turns), with ellie's memory, tools and permission checks.
3. The phone streams the reply back into speech clause by clause, says fillers while the answer is slow, and handles
   barge-ins (the person talking over ellie).

The research that led here (full-duplex models like moshi and personaplex, a Mac cascade, an on-phone speech model)
is in [INDEX.md](INDEX.md). Its claim: on this hardware a tandem design wins, a fast voice layer on the phone with
ellie as the backend. [architecture.md](architecture.md) says which part runs where, and why.

## Where things are

| What | Where |
| --- | --- |
| All Ellie Live work | branch `ellie-live`, local only (not pushed), worktree `.claude/worktrees/ellie-live` in this repo |
| The iPhone app | `experiments/ellie-live/iphone/Voice/` (app), `iphone/Bench/` (shared turn logic and benchmarks), `iphone/project.yml` (xcodegen) |
| The app's state, rules and change log | `experiments/ellie-live/iphone/README.md`: which build is on the phone, what changed in each build |
| Pi side (in inkling) | `src/live-turns.ts` (the voice endpoint), `src/voice-context.ts`, `src/voice.ts`, `src/voice-intake.ts`, `src/gemini.ts`, `src/wa-version.ts`; merged to master in PRs #13 to #29 |
| Turn-taking policy and tests | `experiments/ellie-live/turn/` (`policy.py`, `test_policy.py`), mirrored in `iphone/Bench/Turn.swift`; see [turn-taking.md](turn-taking.md) |
| Stage timings | `experiments/ellie-live/timing/join.py` joins the phone's `diag.log` with the Pi's `live-timing.jsonl` by request id |
| Filler sounds | `iphone/Voice/um-rise.f32` and `iphone/Voice/so.f32`, made by `iphone/make_um_samples.py` and `iphone/make_so_samples.py` |
| Research, older phases | `experiments/ellie-live/frontend/`, `cascade/`, `runtime/`, `dashboard/`; results in the `results-*.md` files here |

## Read in this order

1. [INDEX.md](INDEX.md): the research claim and the word list.
2. [architecture.md](architecture.md): phone versus Pi versus model.
3. `experiments/ellie-live/iphone/README.md`: the installed build, the phone rules, and each change with its reason.
4. [first-conversation.md](first-conversation.md) and [phone-2026-12-05.md](phone-2026-12-05.md): what went wrong in
   the first real calls (false barge-ins from echo, late Apple recognition, LFM saying the wrong thing).
5. [turn-taking.md](turn-taking.md) and [openers.md](openers.md): how a turn ends, and what ellie says first.
6. [speculation-audit.md](speculation-audit.md): starting the answer before the turn ends made no measurable
   difference (z = -0.01); not extended, because of Gemini rate limits (429).
7. [parked.md](parked.md): things set aside on purpose.
8. `git log master..ellie-live`: about 120 commits, each message says what changed and why.

## The state on 2026-12-06

The phone runs commit `8c28b9f` (installed 2026-12-06: the latency merge on top of `ba8a208`, which was `b3c3f7b` before the history rewrite, with the uhm off by default). The Pi runs master at `d63187f` (PR #29), with WhatsApp connected.

Changes from 2026-12-06 that a reviewer should know:

1. Answers can start with "uhm" (a Kokoro sample, picked by ear), off by default since 2026-12-06 ("Start answers with
   uhm"): heard on every answer it grated. If no answer has started 1.8 s after the person stops,
   ellie says "so" (0.58 s, made from Kokoro's standalone "So..."). Real answers started a median 3.0 s after the end
   of speech (22 answers). The answer always waits for a filler to finish. One setting, "Fillers before answers",
   turns off every filler.
2. Barge-in recording fix (`9cf827d`): when a barge-in paused ellie, the half-said sentence was dropped from the saved
   audio and the caption, because a paused player stops reporting its position. A sentence arriving during that pause
   also restarted playback over the person. Both fixed.
3. "Record the screen too" (`503e722`, off by default): ReplayKit records the app's screen, then the conversation's own
   audio is laid over it and the video goes to Photos. Not yet tried in a real call.
4. Pi: undici keeps connections warm for 5 minutes (a request after 10 s idle went from 450 ms to 90 ms), the voice
   prompt is capped, and WhatsApp reconnects with the version web.whatsapp.com reports (Baileys' own lookup 404s and
   its fallback is refused with 405). The voice endpoint retries its Tailscale bind at boot.
5. Speakable text: numbers, money, units and dates are rewritten before Kokoro says them (`Voice/Speakable.swift`).

Open problems:

1. Most turns end on the silence ceiling rather than Smart Turn, probably because the transcript lags. A replay of
   saved audio would confirm it.
2. Gemini rate limits (429) during long calls.
3. The Mac build of the app ("Designed for iPhone") builds but does not launch outside Xcode.

## Rules for working on it

1. Commit locally on `ellie-live`. Do not push or merge it without srijan's say-so.
2. Phone installs only when srijan asks. Install `Voice.app` by name
   (`build/Build/Products/Release-iphoneos/Voice.app`): the build folder also holds `Bench.app`, and a glob picks it.
3. Pi deploys, restarts and `.env` changes need srijan's yes. Prepare them and ask.
4. Verify each change with a measurement: a build, a test, a log line, a level or a transcript, not only "it compiles".
   For sounds, measure the sound itself (an onset, a level, a spectrum); Whisper hearing the right word is not enough.
5. People's data stays private. To read feedback, copy `Library/Caches/diag.log` (times in UTC) or one
   `Documents/Conversations/<start>/` folder from the phone with `xcrun devicectl device copy from`, read as narrowly
   as possible, and delete the copies afterwards. Microphone recordings never go to any outside service.
6. No proprietary voice APIs, no voice cloning, no purchases.
