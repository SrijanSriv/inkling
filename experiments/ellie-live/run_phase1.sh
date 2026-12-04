#!/bin/bash
# Phase 1 measurements, one GPU job at a time (parallel runs change each other's timings).
# Usage: bash run_phase1.sh <date> [pid to wait for]
set -euo pipefail
cd "$(dirname "$0")"
D=${1:?date}
export HF_HOME=$HOME/models/ellie-live/hf HF_HUB_OFFLINE=1
F=frontend/.venv/bin/python
C=cascade/.venv/bin/python
R=results
log() { echo "$(date +%H:%M:%S) $*"; }

if [ -n "${2:-}" ]; then log "waiting for pid $2"; while kill -0 "$2" 2>/dev/null; do sleep 15; done; fi

log "moshi frame timing (3000 frames)"
(cd frontend && $F moshi_steps.py --frames 3000 --out ../$R/moshi-steps-$D.json)

log "cascade turn benchmark"
whisper-server -m "$HOME/models/ellie-live/whisper/ggml-large-v3-turbo-q5_0.bin" --host 127.0.0.1 --port 8178 > $R/whisper-server-$D.log 2>&1 &
WS=$!
trap 'kill $WS 2>/dev/null || true' EXIT
for _ in $(seq 60); do curl -s -o /dev/null http://127.0.0.1:8178/ && break; sleep 1; done
(cd cascade && $C bench_turn.py --out ../$R/cascade-$D.json)
kill $WS; trap - EXIT

log "moshi turn-taking (25 trials x 4 tasks)"
(cd frontend && $F exp_turns.py --trials 25 --out ../$R/turns-$D)

log "lead-in ablation (same seed, opening + during-immediate)"
(cd frontend && $F exp_inject.py --trials 20 --seed 11 --kinds opening,during-immediate --lead-in "Okay, I have it." --out ../$R/leadin-$D)

log "listening pairs"
(cd cascade && $C make_listening.py ../$R/inject-$D ../$R)

log "summary"
(cd frontend && $F summarize.py ../$R)
log "done"
