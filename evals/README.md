# Ellie Live evals

Scripted voice turns through the real live-turns endpoint and agent, for invented test users in a scratch data
folder. Nothing reaches WhatsApp, Google or anyone else. The scorecard is in docs/ellie-live/evals.md (ellie-live branch).

On the Pi, against the live release (`~/ellie-eval` holds symlinks to `inkling-releases/current`: src, node_modules,
package.json, tsconfig.json, assets, .env; and this folder):

    cd ~/ellie-eval && INKLING_DATA_DIR=/tmp/ellie-eval-x node --import tsx evals/harness.ts --repeat 2 [--held-out] [--only id,id]

Options: `--endpoint-ms` (phone's turn-end wait, default 820), `--gap-ms` (between turns, default 12000: Gemini's free
tier is 15 requests a minute for the whole key, shared with the real Ellie). Runs land in `evals/runs/` (not committed).
