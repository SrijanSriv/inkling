"""Samples for a pondering answer start: hum, then an answer that begins slower, softer and lower and settles into
Ellie's normal voice. Uses only levers the phone's Kokoro has (one speed per piece) plus resampling and gain.

  ../cascade/.venv/bin/python make_ponder_samples.py   -> ../results/ponder-<variant>.wav and ponder-all.m4a
"""
import subprocess, sys
from pathlib import Path
import numpy as np, soundfile as sf
sys.path.insert(0, str(Path(__file__).parent.parent / "cascade"))
import espeak_fix  # noqa: F401
from kokoro import KPipeline

SR = 24000
OUT = Path(__file__).parent.parent / "results"
ANSWERS = [
    ["The train leaves at six forty,", "from platform two, so you have about twenty minutes."],
    ["I'd go with the blue one,", "it's lighter, and the battery lasts longer."],
    ["Your next meeting is at three,", "with Priya, about the budget."],
]
pipe = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M")


def tts(text, speed=1.0):
    return np.concatenate([np.asarray(r.audio) for r in pipe(text, voice="af_heart", speed=speed)]).astype(np.float32)


def trim(x, thr=0.01):
    idx = np.where(np.abs(x) > thr)[0]
    return x[max(0, idx[0] - 480):idx[-1] + 960] if len(idx) else x


def lower(text, speed, semitones):
    """Pitch down by resampling: synthesize faster, then stretch, so the duration stays that of `speed`."""
    f = 2 ** (semitones / 12)
    x = trim(tts(text, speed / f))
    n = int(len(x) / f)
    return np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)


def ramp(x, start, secs):
    g = np.ones(len(x), np.float32)
    n = min(len(x), int(secs * SR))
    g[:n] = start + (1 - start) * (np.linspace(0, 1, n) ** 0.7)
    return x * g


def words_split(text, k):
    w = text.split()
    return " ".join(w[:k]), " ".join(w[k:])



def build(answer, v):
    a, b = answer
    gap = np.zeros(int(0.08 * SR), np.float32)
    if v == "A":   # today: the answer straight at normal speed
        body = [trim(tts(a + " " + b))]
    elif v == "B":  # first clause slower, the rest normal
        body = [trim(tts(a, 0.85)), gap, trim(tts(b))]
    elif v == "C":  # three steps of speed with a soft start
        a1, a2 = words_split(a, 3)
        body = [ramp(trim(tts(a1 + ",", 0.8)), 0.6, 0.8), trim(tts(a2, 0.9)), gap, trim(tts(b))]
    elif v == "D":  # C, lower in pitch at the start, settling back
        a1, a2 = words_split(a, 3)
        body = [ramp(lower(a1 + ",", 0.8, -1.5), 0.6, 0.8), lower(a2, 0.9, -0.7), gap, trim(tts(b))]
    elif v == "E":  # stronger D: starts near where the hum ends (about 170 Hz), quieter and slower
        a1, a2 = words_split(a, 3)
        body = [ramp(lower(a1 + ",", 0.78, -2.5), 0.5, 1.0), lower(a2, 0.88, -1.2), gap, trim(tts(b))]
    return np.concatenate(body)


def main():
    OUT.mkdir(exist_ok=True)
    hum = {2: np.fromfile(Path(__file__).parent / "Voice/hum-2.f32", np.float32), 3: np.fromfile(Path(__file__).parent / "Voice/hum-3.f32", np.float32)}
    pause = np.zeros(int(0.15 * SR), np.float32)
    silence = np.zeros(int(1.2 * SR), np.float32)
    every = []
    for v in "ABCDE":
        clips = []
        for i, ans in enumerate(ANSWERS):
            clips += [hum[2 if i % 2 == 0 else 3], pause, build(ans, v), silence]
        x = np.concatenate(clips)
        x = x / max(1e-6, np.abs(x).max()) * 0.9
        sf.write(OUT / f"ponder-{v}.wav", x, SR)
        every += [x, np.zeros(2 * SR, np.float32)]
    sf.write(OUT / "ponder-all.wav", np.concatenate(every), SR)
    subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", str(OUT / "ponder-all.wav"), str(OUT / "ponder-all.m4a")], check=True)
    print("wrote", *(f"ponder-{v}.wav" for v in "ABCDE"), "ponder-all.m4a")


if __name__ == "__main__":
    main()
