# Architecture: a voice frontend beside ellie

Back to the [main note](INDEX.md). Words follow the main note's word list.

## Three parts

| Part | Runs where | Owns | Code |
| --- | --- | --- | --- |
| voice frontend | the Mac (MLX, Metal) | listening, speaking, turn timing, deciding when to delegate, speaking delivered results | `experiments/ellie-live/frontend/` (moshi), `experiments/ellie-live/cascade/` (cascade) |
| task runtime | beside the frontend, loopback HTTP | task ids, revisions, cancellation, deduplication, stale-result dropping, the delivery queue | `experiments/ellie-live/runtime/tasks.ts`, `server.ts` |
| backend | ellie on the pi (today: the deterministic backend) | memory, reasoning, tools, permissions, drafts and confirmations | `src/agent.ts` `respond()`, through the per-chat queue in `src/index.ts` |

## Task contract (v1)

1. `POST /v1/tasks {requestId, objective}` returns a task with `id` and `revision: 1`. A repeated `requestId` returns the same task.
2. `POST /v1/tasks/:id/revise {instruction}` aborts the running revision and starts revision n+1 with the instruction appended.
3. `POST /v1/tasks/:id/cancel` aborts the run and marks the task `cancelled`.
4. `GET /v1/events` streams `task.accepted`, `task.revised`, `task.cancelled`, `task.dropped` and `task.delivery` events.
5. A `task.delivery` has `kind` `partial`, `result` or `failed`. A failure carries the backend's own error text.

The runtime drops any backend event whose revision is older than the task's current revision. It also drops events that arrive after the task ended. Each delivery leaves the queue once. Tests: `experiments/ellie-live/runtime/tasks.test.ts` (11) and `server.test.ts` (2).

## Rules the contract keeps

1. Speech interruption stops audio only. Only `cancel` stops a task. This matches the qwen audio agent and gpt-live delegation docs.
2. The frontend may phrase a delivered result. The frontend must not change names, numbers, times or the action status.
3. A result is spoken only at an opening: the user is quiet and the frontend is between words. Results that arrive together are spoken one at a time.
4. A failed task is reported as a failure. The frontend never speaks progress the runtime did not deliver.

## Connecting ellie (phase 3, not built)

1. An `ellieBackend` implements `Backend.run(task, signal, emit)`.
2. `run` puts an `Incoming` with `requestId` set to `<task id>@<revision>` into the owner's per-chat queue in `src/index.ts`, the same queue microphone turns use.
3. The reply from `respond()` becomes `emit({kind: "result"})`. A thrown error becomes `emit({kind: "error"})`.
4. Drafts keep their current rule. A send waits for a typed or spoken yes in a later message, and `PLAIN_YES` handling stays in code.
5. `signal` abort cannot undo a tool that already ran. Cancellation stops later steps and drops the delivery.

The pi has 608 MB of free memory, so the voice models stay off the pi. The runtime can run on the Mac or on the pi. Running it on the pi puts the queue next to ellie and leaves only audio and events on the network.

## Result injection into moshi

Moshi produces one text token and eight audio tokens every 80 ms. The depth transformer generates each frame's audio conditioned on that frame's text token. `ForcingSampler` in `frontend/moshi_session.py` returns queued result tokens instead of sampled ones. Moshi then speaks the result in its own voice, in the same session, with its KV cache intact. `word_schedule` lays out each word as an end-of-padding token, its sentencepiece pieces, and padding tokens for the word's duration.
