"""Samples for answers whose first word is held, as when someone is still deciding ("the... train leaves at").
Kokoro predicts a duration per sound and then builds the audio from those durations; the held sound's duration
is set before the audio is made, so the voice itself drags it (no stretching afterwards, which made the "mama"
wobble). The phone's Kokoro rewrites durations the same way for punctuation pauses (KokoroAnePauses.apply).

  ../cascade/.venv/bin/python make_drag_samples.py   -> ../results/drag-<frames>.wav, drag-all.m4a
"""
import subprocess, sys
from pathlib import Path
import numpy as np, soundfile as sf, torch
sys.path.insert(0, str(Path(__file__).parent.parent / "cascade"))
import espeak_fix  # noqa: F401
from kokoro import KPipeline

SR, FRAME = 24000, 600          # one duration unit is 600 samples (25 ms)
OUT = Path(__file__).parent.parent / "results"
ANSWERS = ["The train leaves at six forty from platform two, so you have about twenty minutes.",
           "I'd go with the blue one, it's lighter and the battery lasts longer.",
           "Your next meeting is at three, with Priya, about the budget.",
           "Maybe try the Thai place, it's open till eleven."]
# Sounds a person can hold: vowels and diphthong parts, and the continuants r, l, m, n.
HOLDABLE = set("aeiouæɑɐɒɔəɛɜɪʊʌᵻIAOWYɚɝɹlmnŋ")

pipe = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M")
hold: dict[int, int] = {}       # input position -> frames
level = {"on": False}           # hold the pitch level and let it fall a little, instead of the model's rise
span: dict[str, tuple[int, int]] = {}
_ri = torch.repeat_interleave


def repeat(x, d, *a, **k):
    if hold and d.dim() == 1 and len(d) == len(x):
        d = d.clone()
        for i, frames in hold.items():
            d[i] = max(int(d[i]), frames)
            start = int(d[:i].sum())
            span["held"] = (start, start + int(d[i]))
    return _ri(x, d, *a, **k)


_f0n = pipe.model.predictor.F0Ntrain


def f0n(*a, **k):
    f0, n = _f0n(*a, **k)
    if level["on"] and "held" in span:
        s, e = (2 * v for v in span["held"])        # two pitch values per frame
        e = min(e, f0.shape[-1])
        start = f0[..., s + 2].clone()             # the pitch the sound starts on
        f0[..., s:e] = start.unsqueeze(-1) * torch.linspace(1.0, 0.93, e - s)
    return f0, n


pipe.model.predictor.F0Ntrain = f0n


torch.repeat_interleave = repeat


def held_position(phonemes: str) -> int:
    """The last holdable sound of the first word, as a position in the model input (1 + character index)."""
    first = phonemes.split(" ")[0]
    for j in range(len(first) - 1, -1, -1):
        if first[j] in HOLDABLE:
            return 1 + j
    return 1


def say(text: str, frames: int | None) -> np.ndarray:
    _, tokens = pipe.g2p(text)
    ps = "".join(t.phonemes + (" " if t.whitespace else "") for t in tokens if t.phonemes).strip()
    hold.clear(); span.clear()
    if frames:
        hold[held_position(ps)] = frames
    audio = KPipeline.infer(pipe.model, ps, pipe.load_voice("af_heart"), 1).audio.numpy()
    hold.clear()
    idx = np.where(np.abs(audio) > 0.01)[0]
    return audio[max(0, idx[0] - 480):idx[-1] + 960].astype(np.float32)


def main():
    OUT.mkdir(exist_ok=True)
    hums = [np.fromfile(Path(__file__).parent / f"Voice/hum-{n}.f32", np.float32) for n in (2, 3)]
    pause, gap = np.zeros(int(0.12 * SR), np.float32), np.zeros(int(1.2 * SR), np.float32)
    every = []
    # today's; held 0.3 s as the model says it (its pitch rises); held 0.3 and 0.4 s level, falling slightly
    for name, frames, flat in (("drag-0", None, False), ("drag-12-rise", 12, False), ("drag-12-level", 12, True), ("drag-16-level", 16, True)):
        level["on"] = flat
        clips = []
        for i, a in enumerate(ANSWERS):
            clips += [hums[i % 2], pause, say(a, frames), gap]
        x = np.concatenate(clips)
        x = x / np.abs(x).max() * 0.9
        sf.write(OUT / f"{name}.wav", x, SR)
        every += [x, np.zeros(2 * SR, np.float32)]
        print(name, f"{len(x) / SR:.1f}s")
    sf.write(OUT / "drag-all.wav", np.concatenate(every), SR)
    subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", str(OUT / "drag-all.wav"), str(OUT / "drag-all.m4a")], check=True)


if __name__ == "__main__":
    main()
