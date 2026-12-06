"""PersonaPlex smoke test: one synthetic question, 10 s of listening, then whisper on what it said.
Run: HF_HUB_OFFLINE=1 .venv/bin/python smoke_personaplex.py ../results/smoke/personaplex
"""
import sys
from pathlib import Path

import numpy as np

from audio import say, transcribe, write_wav
from moshi_session import FRAME, RATE
from personaplex_session import PersonaPlexSession

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
models = Path.home() / "models/ellie-live"
sess = PersonaPlexSession(str(models / "personaplex-mlx-q4"), str(models / "personaplex-voices"))
print(f"load {sess.load_s:.1f} s, prompt {sess.prompt_frames} frames")
q = say("Hi, what is your name, and what can you help me with?", "Samantha")
inp = np.concatenate([np.zeros(RATE // 2, np.float32), q, np.zeros(10 * RATE, np.float32)])
pcm, text, ms = [], [], []
for k in range(len(inp) // FRAME):
    s = sess.step(inp[k * FRAME:(k + 1) * FRAME])
    pcm.append(s.pcm if s.pcm is not None else np.zeros(FRAME, np.float32))
    ms.append(s.step_ms)
    if s.piece:
        text.append(s.piece)
audio = np.concatenate(pcm)
write_wav(out / "personaplex.wav", audio)
write_wav(out / "stereo-user.wav", inp[: len(audio)])
heard = transcribe(audio)["text"]
print("text stream:", "".join(text).strip())
print("whisper:", heard)
print(f"step p50 {np.percentile(ms, 50):.0f} ms, rms {np.sqrt((audio ** 2).mean()):.3f}")
