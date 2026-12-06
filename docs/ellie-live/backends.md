# Backends: where the voice frontend's answers come from

Back to the [main note](INDEX.md). Words follow the main note's word list, plus the words below.

The claim: one setting, `ELLIE_LIVE_BACKEND`, picks the source of every answer. A path with a missing setting stops startup and names the setting. Every path stands alone, with no fallback.

Both real paths pass their stubbed tests (14 tests). The gemini path answered 18 of 20 real questions, with a result 2,887 ms after submit (median). The ellie path answered 20 of 20 through the Pi, 3,242 ms after submit (median).

## Words in this note

| Word | Meaning |
| --- | --- |
| gemini path | inkling's own agent turn, run inside the runtime process on the mac, with a Gemini key and a separate data folder. No WhatsApp. |
| ellie path | the turn goes to the Ellie already running on the Pi, into the owner's chat queue. |
| live turns | the small endpoint inside inkling (`src/live-turns.ts`) that the ellie path calls. |
| microphone turn | inkling's existing kind of spoken turn. It cannot approve drafts, cannot call `confirm_send`, and cannot change access. |

## What happens

1. The runtime reads `ELLIE_LIVE_BACKEND`: `deterministic` (the default), `gemini` or `ellie`.
2. The runtime checks the settings that path needs. A gap stops startup with a list of the missing settings.
3. Each task revision becomes one microphone turn, so every voice rule in `respond()` applies.
4. On the gemini path, the turn runs in-process, one at a time. Text the agent sends to the chat joins the reply.
5. On the ellie path, the runtime posts the turn to live turns on the Pi. The Pi queues it in the owner's chat, behind typed messages.
6. The reply text comes back as the task's result. On the ellie path, the reply also appears in the owner's WhatsApp chat.
7. A cancel or a revision closes the request. A turn that has not started is taken out of the queue. A turn already running finishes, and its reply is dropped as stale.

## What each path refuses

| Request | gemini path | ellie path |
| --- | --- | --- |
| sending a message, email or invite | the draft is dropped; the result says nothing was sent | the preview goes to WhatsApp; the yes must be typed there |
| reminders, images, sign-in links | refused: "needs WhatsApp, which the gemini path does not connect" | allowed, as for any microphone turn |
| approvals, access changes, self-changes | refused by the microphone rules | refused by the microphone rules |

## Measured: the gemini path

One run on the mac, 20 harmless questions in a row (`results/backend-gemini-2026-12-04.jsonl`):

| Measure | Value |
| --- | --- |
| answered | 18 of 20 |
| failed | 2 of 20, both Google's quota error (429), delivered as failed tasks |
| submit to result, p50 (18 answered) | 2,887 ms |
| submit to result, p90 | 3,628 ms |
| range | 2,028 to 6,926 ms |

1. The key is the same key the Pi uses, so this run spent the Pi's quota. The 429s show the daily or per-minute limit was reached.
2. The answers themselves were not checked: the trace stores timing and failures, never reply text.
3. A PersonaPlex job ran on the same mac at the time, so this latency may be high. This is one run.

## Measured: the ellie path

One run from the mac to the Pi, 20 harmless questions in a row (`results/backend-ellie-2026-12-04.jsonl`), after the endpoint was deployed (inkling#13, commit `a6951d1`):

| Measure | Value |
| --- | --- |
| answered | 20 of 20 |
| submit to result, p50 | 3,242 ms |
| submit to result, p90 | 18,185 ms |
| range | 725 to 19,152 ms |

1. The mac is not on the Tailscale network, so the run went through an SSH tunnel (`localhost:8797` to the Pi's Tailscale address).
2. The p90 is six times the median. The cause is Gemini's own response time. The Pi's log records each model call's duration (`modelMs`), and the 4 slowest turns match it:

| Turn | Submit to result | Where the time went (Pi log) |
| --- | --- | --- |
| 10 | 19,152 ms | model calls of 2,154 ms and 3,268 ms; then a tool failed after 11.7 s with Gemini's 503 "high demand"; then a 1,963 ms call |
| 11 | 18,185 ms | one model call of 18,160 ms, for a 2-token answer |
| 3 | 9,427 ms | one model call of 9,389 ms |
| 19 | 8,205 ms | one model call of 8,167 ms |

3. The queue, the endpoint and the tunnel added about 25 ms on turn 11 (18,185 against 18,160). The fix belongs at the model call, for example a second request when the first is slow. That fix is out of scope here.
4. Every answer also appeared in the owner's WhatsApp chat, as designed.

## Failures the frontend sees

| Failure | Message delivered as a failed task |
| --- | --- |
| no key (gemini) | startup stops: `GEMINI_API_KEY or INKLING_GEMINI_API_KEY_FILE (the Gemini key)` |
| bad key (gemini) | Google's own error, for example `400 ... Please pass a valid API key` (checked against Google, 1 call) |
| network down (gemini) | the provider's error, for example `fetch failed` |
| Pi unreachable | `Ellie on the Pi is unreachable at <host> (ECONNREFUSED)` |
| wrong secret | `Ellie on the Pi rejected the live secret` |
| Ellie's WhatsApp down | `Ellie on the Pi: Ellie's WhatsApp is not connected right now` |
| timeout on the Pi (120 s) or in the runtime (130 s) | `No reply within ...` or `did not answer within ...` |
| Ellie's turn failed | `Ellie on the Pi: Ellie failed to answer: <reason>` |

## What to do: run a path

1. Copy `experiments/ellie-live/env.live.example` to `experiments/ellie-live/.env.live`. Git ignores the copy.
2. For the gemini path, fill in `GEMINI_API_KEY` and a new `INKLING_SECRET_KEY` (`openssl rand -base64 32`).
3. Start the runtime: `ELLIE_LIVE_BACKEND=gemini node --env-file=experiments/ellie-live/.env.live --import tsx experiments/ellie-live/runtime/server.ts`.
4. For the ellie path, the Pi needs the deploy steps below first. Then set `ELLIE_LIVE_PI_URL` and `ELLIE_LIVE_PI_SECRET`.

## Deploy steps for the ellie path (each needs the owner's yes)

1. Merge `src/live-turns.ts` and its edits to `src/index.ts`, `src/config.ts` and `.env.example` into `master`. The Pi's updater deploys only merged `master` code.
2. On the Pi, add `INKLING_LIVE_SECRET` (`openssl rand -hex 32`) and `INKLING_LIVE_HOST=<the Pi's Tailscale IPv4 address>` to its `.env`.
3. Restart the assistant once. The log line `live turns listening on <host>:8792` confirms the endpoint.
4. Put the same secret in the mac's `.env.live` as `ELLIE_LIVE_PI_SECRET`.

## Why this design

1. Both paths send the turn as a microphone turn. inkling already blocks spoken approvals and sending tools for that kind of turn. A new kind of turn would need its own copy of every rule.
2. The ellie path joins the owner's queue instead of calling `respond()` directly. The queue keeps the turn in order with typed messages and with scheduled jobs.
3. The live-turns endpoint refuses any address outside loopback and Tailscale, both where it listens and for each caller. A secret shorter than 32 characters turns the endpoint off.

## What you must not change

1. A spoken turn never approves anything. Approvals stay typed in WhatsApp.
2. The gemini path never reads the Pi's data or `data/`. Startup refuses `data/`.
3. The live-turns endpoint stays off until `INKLING_LIVE_SECRET` is set.

## Where to look

| Claim | Source |
| --- | --- |
| the switch and its setup errors | `experiments/ellie-live/runtime/choose-backend.ts` |
| gemini path | `runtime/local-ellie.ts` |
| ellie path client | `runtime/pi-ellie.ts` |
| live-turns endpoint | `src/live-turns.ts`, its wiring in `src/index.ts` |
| tests | `runtime/backends.test.ts` (14 tests); all runtime tests: 31 pass |
| smoke runs | `runtime/smoke-backend.ts`, results in `results/backend-<path>-2026-12-04.jsonl` |

## The check

1. **The reader's case.** `npx tsx --test experiments/ellie-live/runtime/*.test.ts` passes, including a revision that delivers only the revised reply on both paths.
2. **The case that must still succeed.** With no setting, the runtime starts with the deterministic backend, as before.
3. **A decoy.** A gemini path that runs each revision at once also passes the success test. The same path fails the revision test, because the revision would write history beside the old turn. Removing the queue in `local-ellie.ts` made that test fail (checked once).

## Done when

1. Both stubbed adapters pass their tests. Done.
2. A smoke run of each path answers at least 20 harmless questions, with latency from submit to result (p50, p90). Done for the gemini path (18 of 20). Done for the ellie path (20 of 20).

## Out of scope

1. Streaming partial answers from either path. Both deliver one final result.
2. Stopping a turn that has already started on the Pi. The turn finishes, and its reply still reaches WhatsApp.
3. Live turns for anyone but the owner.
