import time, numpy as np, mlx.core as mx
from moshi_session import MoshiSession, FRAME
s = MoshiSession()
m = s.model
# split one step: mimi encode / LM (temporal + depformer) / mimi decode
enc, lm, dec, temporal = [], [], [], []
pcm = (np.random.randn(FRAME) * 0.01).astype(np.float32)
for k in range(120):
    t0 = time.perf_counter(); codes = s.mimi.encode_step(pcm[None, None, :]); t1 = time.perf_counter()
    codes = mx.array(codes).transpose(0, 2, 1)[:, :, :8]
    tok = s.gen.step(codes[0]); mx.eval(tok); t2 = time.perf_counter()
    a = s.gen.last_audio_tokens()
    if a is not None: s.mimi.decode_step(np.array(a[:, :, None]).astype(np.uint32))
    t3 = time.perf_counter()
    if k > 10: enc.append(t1-t0); lm.append(t2-t1); dec.append(t3-t2)
# temporal transformer alone (no depformer): time text_linear path via a forward on cache copy is invasive; instead time depformer.sample alone
x = mx.zeros((1, 1, 4096), dtype=mx.bfloat16)
from moshi_mlx.utils import Sampler
for k in range(60):
    t0 = time.perf_counter()
    out = m.depformer.sample(x, Sampler(), mx.array([[3]]), m.depformer_cache); mx.eval(out)
    if k > 5: temporal.append(time.perf_counter() - t0)
f = lambda v: f"p50 {np.percentile(v,50)*1000:6.1f} ms  p95 {np.percentile(v,95)*1000:6.1f}"
print("mimi encode     ", f(enc)); print("LM step (all)   ", f(lm)); print("mimi decode     ", f(dec)); print("depformer alone ", f(temporal))
print("mlx", mx.__version__, "device", mx.default_device())
