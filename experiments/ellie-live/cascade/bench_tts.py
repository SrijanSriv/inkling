"""Warm Kokoro latency on this machine: time to first audio of a reply's first sentence, and real-time factor.

RTF = generation time / generated audio duration (below 1 is faster than real time).
Run: .venv/bin/python bench_tts.py --device cpu --n 100 --out ../results/tts-<date>.json
"""
import argparse
import json
import time
from pathlib import Path

import numpy as np
import torch
import espeak_fix  # noqa: F401
from kokoro import KPipeline

SENTENCES = [
    "Sure.",
    "Okay, give me a second to check that.",
    "Priya is waiting at gate four eight one seven.",
    "The train leaves at six forty from platform two, so you have about twenty minutes.",
    "I found three places nearby that are open late; the closest one is a ten minute walk from you.",
]


def stats(xs: list[float]) -> dict:
    a = np.array(xs)
    return {"n": len(a), "mean": a.mean(), "sd": a.std(ddof=1) if len(a) > 1 else 0.0, "min": a.min(),
            "p50": np.percentile(a, 50), "p90": np.percentile(a, 90), "p95": np.percentile(a, 95),
            "p99": np.percentile(a, 99), "max": a.max()}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--n", type=int, default=100)
    ap.add_argument("--voice", default="af_heart")
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()
    t0 = time.perf_counter()
    pipe = KPipeline(lang_code="a", device=a.device, repo_id="hexgrad/Kokoro-82M")
    load_s = time.perf_counter() - t0
    cold = {}
    for i, s in enumerate(SENTENCES):
        t = time.perf_counter()
        next(iter(pipe(s, voice=a.voice)))
        if i == 0:
            cold["first_call_s"] = time.perf_counter() - t
    rows = {}
    for s in SENTENCES:
        first, rtf = [], []
        for _ in range(a.n):
            t = time.perf_counter()
            audio_s, got_first = 0.0, None
            for r in pipe(s, voice=a.voice):
                if got_first is None:
                    got_first = time.perf_counter() - t
                audio_s += len(r.audio) / 24000
            total = time.perf_counter() - t
            first.append(got_first * 1000)
            rtf.append(total / audio_s)
        rows[s] = {"first_audio_ms": stats(first), "rtf": stats(rtf), "audio_s": audio_s, "raw_first_audio_ms": first, "raw_rtf": rtf}
        print(f"{a.device} {len(s):3d} chars  first p50 {np.percentile(first, 50):6.1f} ms  p95 {np.percentile(first, 95):6.1f}  rtf p50 {np.percentile(rtf, 50):.3f}", flush=True)
    a.out.parent.mkdir(parents=True, exist_ok=True)
    a.out.write_text(json.dumps({"device": a.device, "voice": a.voice, "load_s": load_s, **cold, "torch": torch.__version__,
                                 "warm_runs": a.n, "rows": rows}, indent=1, default=float))


if __name__ == "__main__":
    main()
