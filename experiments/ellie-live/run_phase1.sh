#!/bin/bash
# Phase 1 measurements, one GPU job at a time (parallel runs change each other's timings).
# Usage: bash run_phase1.sh <date> [pid to wait for]
set -euo pipefail
cd "$(dirname "$0")"
D=${1:?date}
export HF_HOME=$HOME/models/ellie-live/hf HF_HUB_OFFLINE=1
F=$PWD/frontend/.venv/bin/python
C=$PWD/cascade/.venv/bin/python
R=results
for p in "$F" "$C"; do [ -x "$p" ] || { echo "missing interpreter $p"; exit 1; }; done
log() { echo "$(date +%H:%M:%S) $*"; }

if [ -n "${2:-}" ]; then log "waiting for pid $2"; while kill -0 "$2" 2>/dev/null; do sleep 15; done; fi

log "injection (20 x 5 kinds)"
(cd frontend && $F exp_inject.py --trials 20 --seed 11 --out ../$R/inject-$D) || log "FAILED: frontend step exited $?"

log "moshi frame timing (4500 frames: past the 4096-frame codec limit on purpose)"
(cd frontend && $F moshi_steps.py --frames 4500 --out ../$R/moshi-steps-$D.json) || log "FAILED: frontend step exited $?"

log "cascade turn benchmark"
whisper-server -m "$HOME/models/ellie-live/whisper/ggml-large-v3-turbo-q5_0.bin" --host 127.0.0.1 --port 8178 > $R/whisper-server-$D.log 2>&1 &
WS=$!
trap 'kill $WS 2>/dev/null || true' EXIT
for _ in $(seq 60); do curl -s -o /dev/null http://127.0.0.1:8178/ && break; sleep 1; done
(cd cascade && $C bench_turn.py --out ../$R/cascade-$D.json) || log "FAILED: cascade step exited $?"
kill $WS; trap - EXIT

log "moshi turn-taking (25 trials x 4 tasks)"
(cd frontend && $F exp_turns.py --trials 25 --out ../$R/turns-$D) || log "FAILED: frontend step exited $?"

log "lead-in ablation (same seed, opening + during-immediate)"
(cd frontend && $F exp_inject.py --trials 20 --seed 11 --kinds opening,during-immediate --lead-in "Okay, I have it." --out ../$R/leadin-$D) || log "FAILED: frontend step exited $?"

log "listening pairs"
(cd cascade && $C make_listening.py ../$R/inject-$D ../$R) || log "FAILED: cascade step exited $?"

log "summary"
(cd frontend && $F summarize.py ../$R) || log "FAILED: frontend step exited $?"
log "done"
