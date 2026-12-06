"""Candidate "so"s, said when an answer is slow after the "uhm", in Ellie's Kokoro voice (af_heart). Each is Kokoro's
own "So..." said on its own, from its first sound to where it fades, with the end faded further so it trails off
instead of stopping dead. Cut out of "And so..." (as the um is), the cut fell after the "s": the files started
voiced, with no hiss above 4 kHz, and were heard as "though" with its start missing (srijan, 2026-12-06).

  ../cascade/.venv/bin/python make_so_samples.py   -> ../results/so-<name>.wav, so-choices.m4a
"""
import subprocess
from pathlib import Path
import numpy as np, soundfile as sf, torch
import make_um_samples as m
from make_um_samples import d, seen, where, SR, FRAME, CARRIER  # CARRIER[0]: "ænd"

OUT = m.OUT


def so(hold: int, contour: list[tuple[float, float]] | None, tail: float, speed=0.95):
    phonemes = "sˈoʊ"
    ps = f"{phonemes}…"
    d.hold.clear(); d.span.clear()
    start = 1                                # model input position of the "s" (0 is the start token)
    if hold: d.hold[start + phonemes.index("o")] = hold
    where["um"] = (start, len(phonemes))
    def shaped(*a, **k):
        f0, n = d._f0n(*a, **k)
        s, e = (2 * v for v in seen["span"]); e = min(e, f0.shape[-1])
        if contour:
            xs = np.linspace(0, 1, e - s)
            f0[..., s:e] = torch.tensor(np.interp(xs, [p[0] for p in contour], [p[1] for p in contour]), dtype=f0.dtype)
        return f0, n
    d.pipe.model.predictor.F0Ntrain = shaped
    audio = d.KPipeline.infer(d.pipe.model, ps, d.pipe.load_voice("af_heart"), speed).audio.numpy()
    d.pipe.model.predictor.F0Ntrain = d.f0n
    dur = seen["d"]; pos = lambda i: sum(dur[:i]) * FRAME
    x = audio.astype(np.float32)             # the whole of it: nothing cut at the front
    # Kokoro's "so" drops 20 dB in 40 ms at its end, which sounds cut off, then 0.35 s of near-silence follows.
    # Keep up to where it is 40 dB down, then fade the last `tail` seconds of sound so it trails off.
    W = 240; r = np.array([np.sqrt((x[i:i + W] ** 2).mean()) for i in range(0, len(x) - W, W)])
    on = np.where(r > r.max() / 300)[0]      # from the first audible frame (the hiss is quiet), to 40 dB down at the end
    end = (np.where(r > r.max() / 100)[0][-1] + 1) * W
    x = x[max(0, on[0] * W - int(0.01 * SR)):end + int(0.02 * SR)]
    f = int(0.01 * SR); x[:f] *= np.linspace(0, 1, f)
    g = int(tail * SR); x[-g:] *= np.cos(np.linspace(0, np.pi / 2, g)) ** 1.5
    d.hold.clear(); d.span.clear(); where.clear()
    return x


FALL = [(0, 215), (0.5, 205), (1, 185)]     # a plain statement "so", settling down
LEVEL = [(0, 208), (1, 200)]                # level, about to go on
VARIANTS = {
    "plain":      dict(hold=0, contour=None, tail=0.06),    # Kokoro's own, for comparison
    "soft":       dict(hold=4, contour=FALL, tail=0.15),    # a little longer, settling, fading out
    "soft-level": dict(hold=4, contour=LEVEL, tail=0.15),   # the same, about to go on
    "held-fall":  dict(hold=8, contour=FALL, tail=0.18),
}


def main():
    OUT.mkdir(exist_ok=True)
    ans = [d.say(a, None) for a in d.ANSWERS[:2]]
    um = np.fromfile(Path(__file__).parent / "Voice/um-rise.f32", np.float32)
    z = lambda s: np.zeros(int(s * SR), np.float32)
    every = []
    for name, v in VARIANTS.items():
        x = so(**v)
        sf.write(OUT / f"so-{name}.wav", x, SR)
        # as in a call: the uhm, a wait, the so, then the answer
        every += [x, z(0.8), um, z(0.8), x, z(0.2), ans[0], z(1.2), um, z(0.8), x, z(0.2), ans[1], z(2.2)]
        print(f"so-{name}: {len(x) / SR:.2f} s")
    y = np.concatenate(every); y = y / np.abs(y).max() * 0.9
    sf.write(OUT / "so-choices.wav", y, SR)
    subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", str(OUT / "so-choices.wav"), str(OUT / "so-choices.m4a")], check=True)


if __name__ == "__main__":
    main()
