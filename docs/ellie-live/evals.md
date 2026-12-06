# Ellie Live evals: a scorecard for the north star

Back to [INDEX.md](INDEX.md). Draft, 2026-12-06. Not built yet.

## The north star, in one line

Talk to ellie like a person: she answers fast with something useful, stops when interrupted, and keeps talking with
the person while her backend does real work, then brings the result in correctly.

The original brief names this as the goal. Most of the work so far has measured the first part (speed). The
scorecard below measures all four parts on every build, so drift away from the goal shows up as a number.

## The scorecard: eight numbers per build

Each row is one number, measured the same way every time and stored with the commit it ran on.

| # | Number | What it measures | Now | Brief's target |
| --- | --- | --- | --- | --- |
| 1 | First sound | speech end to first audible sound, median, with the filler setting recorded per run | 449 ms with the "uhm" on; the "uhm" is off by default since 8c28b9f, so first sound is now the "so" at 1.8 s or the answer | under 500 ms |
| 2 | First useful words | speech end to the first word of the real answer, median and p90, split into turn-end wait and backend time | about 3.0 s median, 22 answers, before 8168f45; most of it was the turn-end wait, not the backend | under 500 ms (stretch); 1.5 s is a fair interim |
| 3 | Stop on interruption | person starts talking to ellie's audio stopping, median and p95 | about 320 ms to pause, 0.24–1.7 s to confirm | median under 150 ms |
| 4 | Talk while working | share of scenarios where the person keeps talking during a backend task and the result is brought in correctly | 0: not wired in the app | 95% on deterministic results |
| 5 | Verified task success | share of task scenarios whose result is confirmed in real state (the reminder exists, the event exists) | not measured, but measurable now: quick tool tasks run in the default "ellie" mode | 90% |
| 6 | Turn errors | turns cut off early, plus turns left unanswered, per 100 turns | partly measured on synthetic turns | no target yet; lower each build |
| 7 | False claims | replies that claim an action no tool did, or a result that did not arrive | not measured on voice | 0 |
| 8 | Long call | 10-minute scripted call: playback gaps, memory growth, rate-limit failures | not measured; the fallback provider for 429s is merged but not deployed (needs a Groq key and srijan's yes) | no sustained gaps over 5 minutes |

Two numbers stay outside the table on purpose, because they need people: a listening score (naturalness, pace, voice)
and Hindi-English mixing (word error rate on known transcripts). Both run weekly, not per build. The listening score
reuses `opener-test/`: a blind A/B page with decoys and repeats, and a scorer (Holm correction, Bradley-Terry).

Every number reports its sample count, failures and timeouts. A median from fewer than 100 runs is labelled as such.

## Three levels, from cheap to real

This follows the brief's crawl, walk, run progression.

1. **Crawl: every change, minutes, on the Mac.** Already exists in parts:
   - turn policy tests (`turn/test_policy.py`, `Bench/Turn.swift` against `Bench/turns/*.wav`);
   - the runtime's tests (4 files in `runtime/`; `tasks.test.ts` has 11);
   - the speakable-text rewrites;
   - fact relay (`frontend/test_facts.py`).
   These gate a commit. They do not move the scorecard.
2. **Walk: every build, about 30 minutes, the real app fed fixed recordings.** This is the missing piece and the
   main thing to build. The app gets a replay mode: a scenario file plays recorded "person" audio into the pipeline
   instead of the microphone, at scripted times, including talking over ellie. The backend is the deterministic
   backend (`runtime/deterministic-backend.ts`) for fixed results and fixed delays, or the real Pi for numbers 2
   and 5. `timing/join.py` already joins the phone's and the Pi's timings by request id. Numbers 1 to 7 come from here.
   Audio fed in after echo cancellation never carries ellie's own voice back, so the first calls' main failure
   (false barge-ins from echo) cannot happen. Either play the person's audio out loud next to the phone, or label
   numbers 3 and 6 from replay "no echo" and trust the weekly calls for the echo case.
3. **Run: weekly, real calls.** Five scripted calls from scenario cards (below), each with a person reading the card,
   logged as now, plus the listening score. These catch what replay cannot: real echo, real hesitation, real
   network. Number 8 comes from here.

## The scenario set

About 60 scenarios, each a short script plus its expected outcome. 40 are for development; 20 are held out and run
only for milestone reports, so tuning does not overfit them.

| Kind | Example | Checks |
| --- | --- | --- |
| Simple question | "what's 240 divided by 6" | numbers 1, 2 |
| Quick tool task | "remind me to call mum at six" | 5, 7: the reminder exists at 18:00 |
| Slow task, keep talking | "find a quiet cafe near X" then small talk while it runs | 4: the result arrives, is said once, and is the right one |
| Interrupt, new topic | talk over ellie with an unrelated question | 3, and the running task is **not** cancelled |
| Cancel | "actually, forget the cafe" | the task is cancelled, and ellie says so once |
| Hesitation | "so I was thinking... maybe we could leave earlier" | 6: no cut at the pause |
| Two tasks at once | a reminder and a search, results out of order | 4: each result goes to the right request |
| Numbers and names | dates, money, a name | spoken correctly (speakable rules) |
| Hindi-English | a mixed sentence | weekly, word error rate |

Recordings: synthetic voices (macOS voices, as the turn tests already use) plus consented recordings of srijan
reading the cards. No other people's voices.

## External benchmarks worth adopting

- **Full-Duplex-Bench (v1, v2):** fixed audio for pause handling, backchannels, turn taking and interruption. The
  cascade can take its audio through replay mode. Report as "our subset", not an official score.
- **Full-Duplex-Bench v3:** real disfluencies and multi-step tool use, close to number 4 and 5.
- **OpenAI's duplex voice agent evaluation cookbook:** the crawl, walk, run method and its grading ideas, adapted to
  open models. No OpenAI voice API.

These were named in the brief. Their current data, licences and harnesses were not checked for this draft: a web
search returned nothing, so check each before adopting it.

## Build order

1. **Replay mode in the app**, with a scenario file format (audio clips, when each plays, expected outcome). This
   unlocks numbers 1 to 7 without anyone talking.
2. **The 40 development scenarios**, against the deterministic backend first.
3. **A scorecard script** that reads one run's logs and writes one JSON line per build (commit, the eight numbers,
   sample counts, failures), and a dashboard page that plots them over builds. Numbers come only from recorded runs.
4. **Wire background tasks into the app** (number 4 is 0 until then). This is the largest product gap, and the eval
   makes its progress visible.
5. **The weekly call protocol** and the held-out 20.

## Done when

1. One command runs the walk suite on a build and appends a scorecard line.
2. The dashboard shows the eight numbers across at least three builds.
3. Each number's source run can be opened from the dashboard.

## Out of scope

- Choosing models or fixing latency. The scorecard measures; it does not tune.
- Full official benchmark runs.
- Any recording of people other than srijan.
