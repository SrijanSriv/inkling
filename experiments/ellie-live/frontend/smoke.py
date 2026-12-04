import sys, time, json
import numpy as np
from audio import say, transcribe, write_wav
from moshi_session import MoshiSession, FRAME, RATE
sess = MoshiSession()
print("load_s", round(sess.load_s, 2), flush=True)
ask = say("Hi there! How is your day going so far?", "Samantha")
inp = np.concatenate([np.zeros(RATE // 2, np.float32), ask, np.zeros(RATE * 10, np.float32)])
inp = np.pad(inp, (0, (-len(inp)) % FRAME))
out, ms, text = [], [], []
for k in range(len(inp) // FRAME):
    s = sess.step(inp[k * FRAME:(k + 1) * FRAME])
    ms.append(s.step_ms); text.append(s.piece or "")
    out.append(s.pcm if s.pcm is not None else np.zeros(FRAME, np.float32))
ms = np.array(ms[5:])
print("steps", len(ms), "p50", np.percentile(ms, 50).round(1), "p95", np.percentile(ms, 95).round(1), "max", ms.max().round(1), "over80", int((ms > 80).sum()))
print("monologue:", "".join(text))
o = np.concatenate(out); write_wav(sys.argv[1], o)
print("asr:", transcribe(o)["text"])
