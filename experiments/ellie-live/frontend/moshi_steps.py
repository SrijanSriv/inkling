"""Continuous-session timing for Moshi on this Mac: every frame's LM time and full serial step time.

Feeds N frames of synthetic conversation (speech then silence, repeated) into one session and records per-frame
times, process peak memory, and memory growth, so long-session drift shows up.
Run: .venv/bin/python moshi_steps.py --frames 3000 --out ../results/moshi-steps-<date>.json
"""
import argparse, json, resource, time
import mlx.core as mx
import numpy as np
from audio import say
from moshi_session import FRAME, RATE, MoshiSession

ap = argparse.ArgumentParser(); ap.add_argument("--frames", type=int, default=3000); ap.add_argument("--out", required=True)
ap.add_argument("--model", choices=["moshiko", "personaplex"], default="moshiko")
a = ap.parse_args()
if a.model == "personaplex":  # context 2048: keep --frames under about 1,900 after the 86-frame prompt
    from pathlib import Path
    from personaplex_session import PersonaPlexSession
    m = Path.home() / "models/ellie-live"
    s = PersonaPlexSession(str(m / "personaplex-mlx-q4"), str(m / "personaplex-voices"))
else:
    s = MoshiSession()
lines = [say(t, v) for t, v in [("Hey, what's a good way to spend a rainy Sunday?", "Samantha"),
                                 ("Hmm, I don't know, maybe something indoors. Any ideas?", "Aman"),
                                 ("That sounds nice. Tell me more.", "Tara")]]
loop = np.concatenate([np.concatenate([l, np.zeros(RATE * 4, np.float32)]) for l in lines])
loop = np.pad(loop, (0, (-len(loop)) % FRAME))
lm, step, rss, failure = [], [], [], None
for k in range(a.frames):
  try:
      i = (k * FRAME) % len(loop)
      t0 = time.perf_counter()
      codes = s.mimi.encode_step(loop[i:i + FRAME][None, None, :])
      codes = mx.array(codes).transpose(0, 2, 1)[:, :, :8]
      t1 = time.perf_counter(); tok = s.gen.step(codes[0]); audio = s.gen.last_audio_tokens(); mx.eval(tok); t2 = time.perf_counter()
      if audio is not None:
          s.mimi.decode_step(np.array(audio[:, :, None]).astype(np.uint32))
      t3 = time.perf_counter()
      lm.append((t2 - t1) * 1000); step.append((t3 - t0) * 1000)
      if k % 250 == 0:
          rss.append([k, resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2 ** 30])
  except Exception as e:
    failure = {"frame": k, "minutes": round(k * 0.08 / 60, 2), "error": str(e)}
    print("session failed", failure, flush=True)
    break
json.dump({"model": a.model, "frames": a.frames, "frames_completed": len(step), "failure": failure, "lm_ms": lm, "step_ms": step, "load_s": s.load_s, "peak_rss_gb": rss[-1][1], "rss_by_frame": rss,
           "detail": f"one continuous session, {a.frames} frames ({a.frames * 0.08 / 60:.1f} min of conversation); serial encode+LM+decode; "
                     "lm = temporal + depth transformer only"}, open(a.out, "w"))
print("lm p50", np.percentile(lm, 50), "p95", np.percentile(lm, 95), "step p50", np.percentile(step, 50), "rss", rss[-1])
