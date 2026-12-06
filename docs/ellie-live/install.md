# Install and run ellie live experiments

Back to the [main note](INDEX.md). Everything runs on the Mac, binds to `127.0.0.1`, and sends no audio off the machine.

## Requirements

1. An apple silicon Mac with about 8 GB of free disk.
2. `uv`, `node` 22 or later, and Homebrew.
3. `brew install ffmpeg whisper-cpp espeak-ng`.

## Models (pinned)

| Model | Revision | Size | Where |
| --- | --- | --- | --- |
| `kyutai/moshiko-mlx-q4` | `18e4df760a34d5977a34517d7d1580e07acbb2f1` | 5.19 GB | `~/models/ellie-live/hf` (set `HF_HOME`) |
| `hexgrad/Kokoro-82M` | `f3ff3571791e` (main on 2026-12-04) | 0.33 GB | same cache |
| whisper `ggml-large-v3-turbo-q5_0.bin` | sha256 `394221709cd5…ffa7e2` | 0.57 GB | `~/models/ellie-live/whisper/` (copied from llm-server) |

## Steps

1. `cd experiments/ellie-live/frontend && uv venv --python 3.12 && uv pip install moshi_mlx==0.3.0 numpy sounddevice pytest`.
2. `HF_HOME=~/models/ellie-live/hf .venv/bin/python -c "from huggingface_hub import snapshot_download as s; s('kyutai/moshiko-mlx-q4', revision='18e4df760a34d5977a34517d7d1580e07acbb2f1')"`.
3. `cd ../cascade && uv venv --python 3.12 && uv pip install kokoro==0.9.4 silero-vad==6.2.0 soundfile numpy`.
4. Run the tests: `cd ../runtime && npx tsx --test *.test.ts`, then `cd ../frontend && .venv/bin/python -m pytest -q`.

## Experiments

All commands start in `experiments/ellie-live/`. Set `HF_HOME=~/models/ellie-live/hf HF_HUB_OFFLINE=1` for the Python ones.

1. Injection: `frontend/.venv/bin/python frontend/exp_inject.py --trials 20 --seed 11 --out results/inject-<date>` (about 40 s per trial).
2. Moshi frame timing: `frontend/.venv/bin/python frontend/moshi_steps.py --frames 3000 --out results/moshi-steps-<date>.json`.
3. Kokoro: `cascade/.venv/bin/python cascade/bench_tts.py --device mps --n 100 --out results/tts-kokoro-mps-<date>.json`.
4. Cascade turn: start `whisper-server -m ~/models/ellie-live/whisper/ggml-large-v3-turbo-q5_0.bin --host 127.0.0.1 --port 8178`, then `cascade/.venv/bin/python cascade/bench_turn.py --out results/cascade-<date>.json`.
5. Listening pairs: `cascade/.venv/bin/python cascade/make_listening.py results/inject-<date> results`.
6. Summary: `frontend/.venv/bin/python frontend/summarize.py results`.

Run one GPU experiment at a time. Two at once slow each other down and change the numbers.

## Dashboard

1. `cd dashboard && npx tsx server.ts`.
2. Open `http://127.0.0.1:8790`.
3. The tasks view runs the task runtime with the deterministic backend. `ELLIE_LIVE_DELAY_MS` sets its delay.
4. Listening ratings save to `results/ratings.jsonl`.
