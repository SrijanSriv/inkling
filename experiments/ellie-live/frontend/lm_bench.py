"""LM-only step time (temporal + depth transformer), the part that must fit 80 ms. Prints one JSON line."""
import json, sys, time, numpy as np, mlx.core as mx
from moshi_session import MoshiSession
s = MoshiSession()
codes = mx.zeros((1, 8), dtype=mx.int32) + 1
ts = []
for k in range(150):
    t = time.perf_counter(); tok = s.gen.step(codes); mx.eval(tok); _ = s.gen.last_audio_tokens(); mx.eval(_) if _ is not None else None
    if k >= 20: ts.append((time.perf_counter() - t) * 1000)
print(json.dumps({"mlx": mx.__version__, "p50": round(float(np.percentile(ts, 50)), 1), "p95": round(float(np.percentile(ts, 95)), 1), "n": len(ts)}))
