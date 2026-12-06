"""Moshi turn-taking on this Mac, frame-clocked, in the style of Full-Duplex-Bench v1 (our own synthetic subset,
not the official benchmark; scores are not comparable with published FDB numbers).

Tasks: pause (should not take the turn during a 1.5 s hesitation), respond (onset after the user ends),
interrupt (user cuts in while Moshi talks: time until Moshi goes quiet), backchannel (a short "mm-hmm" while Moshi
talks: Moshi should keep talking).
Run: .venv/bin/python exp_turns.py --trials 25 --out ../results/turns-<date>
"""
import argparse
import json
from pathlib import Path

import numpy as np

from audio import say
from moshi_session import FRAME, RATE, MoshiSession

VOICES = ["Samantha", "Aman", "Tara", "Rishi"]
PAUSED = [("So I was thinking about", "going to the beach this weekend."), ("Can you remind me", "what we talked about yesterday?"),
          ("I really want to learn", "how to cook a proper biryani."), ("The thing is", "my laptop keeps running out of battery.")]
QUESTIONS = ["What is your favourite season and why?", "Can you explain how rainbows form?", "Tell me about a good book you like.",
             "What should I cook for dinner tonight?", "How do airplanes stay in the air?"]
INTERRUPTS = ["Wait, wait, stop. Let me ask something else.", "Sorry to cut in, but can we change the topic?"]
SPEAKING_RMS, MIN_ON, MIN_OFF = 0.02, 5, 4  # frames: 400 ms on, 320 ms off


def activity(pcm: np.ndarray) -> np.ndarray:
    """Per-frame speaking flag from output RMS: switches on after MIN_ON loud frames, off after MIN_OFF quiet ones."""
    loud = np.sqrt((pcm[: len(pcm) // FRAME * FRAME].reshape(-1, FRAME) ** 2).mean(axis=1)) > SPEAKING_RMS
    out, on, run = np.zeros(len(loud), bool), False, 0
    for i, r in enumerate(loud):
        run = run + 1 if r != on else 0
        need = MIN_OFF if on else MIN_ON
        if run >= need:
            on, run = not on, 0
            out[i - need + 1: i + 1] = on
        else:
            out[i] = on
    return out


def onset_after(act: np.ndarray, t: float) -> float | None:
    i = int(t * RATE / FRAME)
    hits = np.nonzero(act[i:])[0]
    return None if not len(hits) else (i + hits[0]) * FRAME / RATE


def offset_after(act: np.ndarray, t: float) -> float | None:
    i = int(t * RATE / FRAME)
    hits = np.nonzero(~act[i:])[0]
    return None if not len(hits) else (i + hits[0]) * FRAME / RATE


def run(sess: MoshiSession, inp: np.ndarray, react=None) -> np.ndarray:
    """Feeds input frames; `react(k, act_so_far)` may return audio to mix in from the next frame on."""
    sess.reset()
    inp = inp.copy()
    out = []
    for k in range(len(inp) // FRAME):
        s = sess.step(inp[k * FRAME:(k + 1) * FRAME])
        out.append(s.pcm if s.pcm is not None else np.zeros(FRAME, np.float32))
        if react:
            extra = react(k, np.concatenate(out))
            if extra is not None:
                i = (k + 1) * FRAME
                inp[i:i + len(extra)] += extra[: len(inp) - i]
                react = None
    return np.concatenate(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--trials", type=int, default=25)
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    sess = MoshiSession()
    rows = []
    for i in range(a.trials):
        v = VOICES[i % len(VOICES)]
        # pause: speech, 1.5 s silence, speech, then 4 s
        p1, p2 = (say(x, v) for x in PAUSED[i % len(PAUSED)])
        pre = int(0.5 * RATE)
        inp = np.concatenate([np.zeros(pre, np.float32), p1, np.zeros(int(1.5 * RATE), np.float32), p2, np.zeros(4 * RATE, np.float32)])
        act = activity(run(sess, inp))
        gap = (pre + len(p1)) / RATE, (pre + len(p1)) / RATE + 1.5
        took = bool(act[int(gap[0] * RATE / FRAME) + 2: int(gap[1] * RATE / FRAME)].any())
        rows.append({"task": "pause", "trial": i, "voice": v, "took_turn_in_pause": took})
        # respond + interrupt + backchannel share one shape: question, then Moshi answers
        q = say(QUESTIONS[i % len(QUESTIONS)], v)
        end = (pre + len(q)) / RATE
        base = np.concatenate([np.zeros(pre, np.float32), q, np.zeros(12 * RATE, np.float32)])
        base_act = activity(run(sess, base))
        on = onset_after(base_act, end - 0.2)
        rows.append({"task": "respond", "trial": i, "voice": v, "onset_ms": None if on is None else round((on - end) * 1000)})
        for task, clip in (("interrupt", say(INTERRUPTS[i % len(INTERRUPTS)], v)), ("backchannel", say("mm-hmm", v))):
            marks = {}

            def react(k, out, clip=clip, marks=marks):
                t = (k + 1) * FRAME / RATE
                if t < end or len(out) < FRAME * 8:
                    return None
                recent = activity(out)
                if "spoke" not in marks and recent[-1]:
                    marks["spoke"] = t
                if "spoke" in marks and t >= marks["spoke"] + 1.0:
                    marks["at"] = t
                    return clip
                return None

            act = activity(run(sess, base, react))
            if "at" not in marks:
                rows.append({"task": task, "trial": i, "voice": v, "skipped": "moshi never spoke"})
                continue
            off = offset_after(act, marks["at"])
            natural = offset_after(base_act, marks["at"])
            natural_ms = None if natural is None else round((natural - marks["at"]) * 1000)
            if task == "interrupt":
                rows.append({"task": task, "trial": i, "voice": v, "stop_ms": None if off is None else round((off - marks["at"]) * 1000),
                             "uninterrupted_stop_ms": natural_ms})
            else:
                kept = bool(off is None or off - marks["at"] > len(clip) / RATE + 1.0)
                rows.append({"task": task, "trial": i, "voice": v, "kept_talking": kept, "uninterrupted_stop_ms": natural_ms,
                             "stopped_after_ms": None if off is None else round((off - marks["at"]) * 1000)})
        (a.out / "results.json").write_text(json.dumps({"rows": rows, "speaking_rms": SPEAKING_RMS}, indent=1))
        print(json.dumps(rows[-4:]), flush=True)
    (a.out / "results.json").write_text(json.dumps({"rows": rows, "speaking_rms": SPEAKING_RMS}, indent=1))


if __name__ == "__main__":
    main()
