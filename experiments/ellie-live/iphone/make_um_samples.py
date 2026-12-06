"""Candidate "um"s to start an answer, in Ellie's Kokoro voice (af_heart). A lone "um" comes out as noise ("Ah,
shoot" in the 17:54 call), so each is said inside "And <um>, the thing is" and cut out of the middle. The held
sound's duration is set before Kokoro makes the audio, and its pitch can be held level and rise at the end, like
the hum srijan picked (hum-4). Uses the same hooks as make_drag_samples.py.

  ../cascade/.venv/bin/python make_um_samples.py   -> ../results/um-<name>.wav, um-choices.m4a
"""
import subprocess
from pathlib import Path
import numpy as np, soundfile as sf, torch
import make_drag_samples as d   # its Kokoro pipeline, with the duration and pitch hooks installed

SR, FRAME = 24000, 600
OUT = Path(__file__).parent.parent / "results"
CARRIER = ("ænd", "ðə θˈɪŋ ɪz")
seen: dict[str, list[int]] = {}
where: dict[str, tuple[int, int]] = {}   # the um's first model position and its length
_rep = torch.repeat_interleave


def record(x, dur, *a, **k):
    if dur.dim() == 1 and len(dur) == len(x):
        out = dur.clone()
        for i, frames in d.hold.items():
            out[i] = max(int(out[i]), frames)
        seen["d"] = out.tolist()
        if "um" in where:
            first, count = where["um"]
            seen["span"] = [int(out[:first].sum()), int(out[:first + count].sum())]
    return _rep(x, dur, *a, **k)


torch.repeat_interleave = record



def um(phonemes: str, hold_char: str | None, frames: int, contour: list[tuple[float, float]] | None, steady=True, speed=0.9):
    ps = f"{CARRIER[0]} {phonemes}, {CARRIER[1]}"
    d.hold.clear(); d.span.clear()
    start = len(CARRIER[0]) + 2          # model input position of the um's first character (1 + index)
    if hold_char:
        d.hold[start + phonemes.index(hold_char) if hold_char in phonemes else start] = frames
    where["um"] = (start, len(phonemes))
    def shaped(*a, **k):
        f0, n = d._f0n(*a, **k)
        s, e = (2 * v for v in seen["span"]); e = min(e, f0.shape[-1])
        if contour:   # absolute pitch (Hz) over the whole um, like hum-4
            xs = np.linspace(0, 1, e - s)
            f0[..., s:e] = torch.tensor(np.interp(xs, [p[0] for p in contour], [p[1] for p in contour]), dtype=f0.dtype)
        if steady:    # hold the loudness the um reaches early on, so a held m doesn't die away
            q = s + (e - s) // 4
            n[..., q:e] = torch.maximum(n[..., q:e], n[..., q:q + 1])
        return f0, n
    d.pipe.model.predictor.F0Ntrain = shaped
    audio = d.KPipeline.infer(d.pipe.model, ps, d.pipe.load_voice("af_heart"), speed).audio.numpy()
    d.pipe.model.predictor.F0Ntrain = d.f0n
    dur = seen["d"]; pos = lambda i: sum(dur[:i]) * FRAME
    a = pos(start); b = pos(start + len(phonemes))   # from the um's first sound to the end of its last
    x = audio[a:b].astype(np.float32)
    f = int(0.01 * SR); x[:f] *= np.linspace(0, 1, f); x[-int(0.03 * SR):] *= np.linspace(1, 0, int(0.03 * SR))
    d.hold.clear(); d.span.clear(); where.clear()
    return x


RISE = [(0, 205), (0.6, 200), (0.85, 214), (1, 240)]   # hum-4's line in Hz: level, then up at the end
LEVEL = [(0, 205), (1, 196)]                             # level, settling slightly
VARIANTS = {
    "um":              dict(phonemes="ˈʌm", hold_char=None, frames=0, contour=None, steady=False),   # Kokoro as it is
    "umm-level":       dict(phonemes="ˈʌm", hold_char="m", frames=14, contour=LEVEL),
    "umm-rise":        dict(phonemes="ˈʌm", hold_char="m", frames=14, contour=RISE),
    "uhm-rise":        dict(phonemes="ˈʌm", hold_char="ʌ", frames=10, contour=RISE),
}


def main():
    OUT.mkdir(exist_ok=True)
    ans = [d.say(a, None) for a in d.ANSWERS[:2]]
    z = lambda s: np.zeros(int(s * SR), np.float32)
    hum = np.fromfile(Path(__file__).parent / "Voice/hum-4.f32", np.float32)
    every = [hum, z(0.8), hum, z(0.12), ans[0], z(2.2)]       # today's hum first, for comparison
    for name, v in VARIANTS.items():
        x = um(**v)
        sf.write(OUT / f"um-{name}.wav", x, SR)
        every += [x, z(0.8), x, z(0.15), ans[0], z(1.0), x, z(0.15), ans[1], z(2.2)]
        print(f"um-{name}: {len(x) / SR:.2f} s")
    y = np.concatenate(every); y = y / np.abs(y).max() * 0.9
    sf.write(OUT / "um-choices.wav", y, SR)
    subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", str(OUT / "um-choices.wav"), str(OUT / "um-choices.m4a")], check=True)


if __name__ == "__main__":
    main()
