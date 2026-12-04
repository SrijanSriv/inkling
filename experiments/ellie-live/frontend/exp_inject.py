"""Can a backend result enter an ongoing Moshi session and be spoken correctly?

Offline and frame-clocked: input audio is fed one 80 ms frame per step, as fast as the model allows, so the
conversation timeline is exact and repeatable. Compute time per step is recorded separately (deadline 80 ms).
Run: .venv/bin/python exp_inject.py --trials 20 --out ../results/inject-<date>
"""
import argparse
import json
import random
import time
from pathlib import Path

import numpy as np

from audio import say, transcribe, write_wav
from facts import fact, score, spoken_digits
from moshi_session import EPAD, FRAME, PAD, RATE, MoshiSession
from trace import Tracer

ASKS = [
    "Hey, can you find out where my friend is waiting for me? Take your time.",
    "Could you check where I'm supposed to meet them? No rush.",
    "Can you look up where the pickup is happening today?",
]
FOLLOW_UP = "Oh and while you do that, I was thinking about dinner later, maybe something light, like a salad or soup."
VOICES = ["Samantha", "Aman", "Tara", "Rishi"]
SILENCE_RMS = 0.01


def frames(pcm: np.ndarray) -> list[np.ndarray]:
    pcm = np.pad(pcm, (0, (-len(pcm)) % FRAME))
    return [pcm[i:i + FRAME] for i in range(0, len(pcm), FRAME)]


def run_trial(sess: MoshiSession, trace: Tracer, trial: dict) -> dict:
    """trial: utterances [(start_s, pcm)], results [(arrive_s, text)], policy, total_s."""
    sess.reset()
    n = int(trial["total_s"] * RATE / FRAME)
    inp = np.zeros(n * FRAME, dtype=np.float32)
    for start, pcm in trial["utterances"]:
        i = int(start * RATE)
        inp[i:i + len(pcm)] += pcm[: len(inp) - i]
    pending = sorted(trial["results"])
    injected, out, steps = [], [], []
    quiet, last_text = 0, PAD
    for k, frame in enumerate(frames(inp)[:n]):
        t = k * FRAME / RATE
        quiet = quiet + 1 if float(np.sqrt(np.mean(frame ** 2))) < SILENCE_RMS else 0
        if pending and t >= pending[0][0] and not sess.injecting:
            opening = quiet >= trial.get("quiet_frames", 8) and last_text in (PAD, EPAD)
            if trial["policy"] == "immediate" or opening:
                arrive, text = pending.pop(0)
                sess.inject(text)
                talking = any(st <= t < st + len(p) / RATE for st, p in trial["utterances"])
                injected.append({"arrive_s": arrive, "inject_s": t, "text": text, "user_talking": talking})
                trace("frontend", "result.accepted", trial=trial["id"], meta={"frame": k, "wait_ms": round((t - arrive) * 1000)})
        s = sess.step(frame)
        last_text = s.text_id
        steps.append(s.step_ms)
        out.append(s.pcm if s.pcm is not None else np.zeros(FRAME, dtype=np.float32))
    out_pcm = np.concatenate(out)
    return {"input": inp, "output": out_pcm, "injected": injected, "steps": steps, "unplaced": pending}


def first_heard(segments: list[dict], words: list[str], after_s: float) -> float | None:
    for s in segments:
        if s["start"] >= after_s - 0.2 and any(w in s["text"].lower() for w in words):
            return s["start"]
    return None


def make_trials(n: int, seed: int) -> list[dict]:
    rng = random.Random(seed)
    trials = []
    for i in range(n):
        voice = VOICES[i % len(VOICES)]
        ask = say(ASKS[i % len(ASKS)], voice)
        ask_end = 0.5 + len(ask) / RATE
        f1 = fact(f"inject-{seed}", f"trial {i}", 1)
        f2 = fact(f"inject-{seed}", f"trial {i} second", 1)
        delay = rng.choice([1.0, 2.0, 3.0])
        base = {"voice": voice, "ask_end": ask_end, "delay": delay}
        trials += [
            {**base, "id": f"control-{i}", "kind": "control", "policy": "opening", "total_s": ask_end + 8,
             "utterances": [(0.5, ask)], "results": [], "facts": [f1]},
            {**base, "id": f"opening-{i}", "kind": "opening", "policy": "opening", "total_s": ask_end + delay + 7,
             "utterances": [(0.5, ask)], "results": [(ask_end + delay, f1["text"])], "facts": [f1]},
        ]
        follow = say(FOLLOW_UP, voice)
        talk_at = ask_end + 1.0
        arrive = talk_at + 1.0  # result lands while the user is mid-sentence
        for policy in ("opening", "immediate"):
            trials.append({**base, "id": f"during-{policy}-{i}", "kind": f"during-{policy}", "policy": policy,
                           "total_s": talk_at + len(follow) / RATE + 8,
                           "utterances": [(0.5, ask), (talk_at, follow)], "results": [(arrive, f1["text"])],
                           "facts": [f1], "user_end": talk_at + len(follow) / RATE})
        trials.append({**base, "id": f"two-{i}", "kind": "two-results", "policy": "opening", "total_s": ask_end + delay + 12,
                       "utterances": [(0.5, ask)], "results": [(ask_end + delay, f1["text"]), (ask_end + delay + 1.0, f2["text"])],
                       "facts": [f1, f2]})
    return trials


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--trials", type=int, default=10)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--keep-audio", type=int, default=3, help="save wavs for the first N trials of each kind")
    ap.add_argument("--kinds", default="", help="comma list of trial kinds to run (default: all)")
    ap.add_argument("--lead-in", default="", help="words spoken before every injected result, e.g. 'Okay, I have it.'")
    ap.add_argument("--model", default="moshiko", choices=["moshiko", "personaplex"])
    ap.add_argument("--voice", default="NATF2", help="PersonaPlex voice prompt")
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    trace = Tracer(a.out / "trace.jsonl", session=f"inject-{a.seed}")
    (a.out / "config.json").write_text(json.dumps(vars(a), default=str))
    t0 = time.monotonic()
    if a.model == "personaplex":
        from personaplex_session import PersonaPlexSession
        models = Path.home() / "models/ellie-live"
        sess = PersonaPlexSession(str(models / "personaplex-mlx-q4"), str(models / "personaplex-voices"), voice=a.voice)
    else:
        sess = MoshiSession()
    trace("frontend", "model.loaded", meta={"load_s": round(sess.load_s, 2), "model": "kyutai/moshiko-mlx-q4@18e4df76"})
    rows, saved = [], {}
    kinds = set(filter(None, a.kinds.split(",")))
    for trial in make_trials(a.trials, a.seed):
        if kinds and trial["kind"] not in kinds:
            continue
        if a.lead_in:
            trial["results"] = [(t, f"{a.lead_in} {text}") for t, text in trial["results"]]
        r = run_trial(sess, trace, trial)
        asr = transcribe(r["output"])
        first_inject = r["injected"][0]["inject_s"] if r["injected"] else trial["ask_end"]
        before = " ".join(s["text"] for s in asr["segments"] if s["end"] <= first_inject + 0.1)
        scores = [score(asr["text"], f) for f in trial["facts"]]
        heard = None
        if r["injected"]:
            heard = first_heard(asr["segments"], [trial["facts"][0]["place"]], r["injected"][0]["inject_s"])
        steps = np.array(r["steps"])
        row = {
            "id": trial["id"], "kind": trial["kind"], "voice": trial["voice"], "delay_s": trial["delay"],
            "facts": [f["text"] for f in trial["facts"]], "transcript": asr["text"],
            "exact": [s["exact"] for s in scores], "content": [s["place"] and s["digits"] for s in scores], "parts": scores,
            "digits_before_injection": spoken_digits(before), "text_before_injection": before,
            "segments": asr["segments"], "total_s": trial["total_s"], "ask_end_s": trial["ask_end"],
            "injected": r["injected"], "unplaced": r["unplaced"],
            "wait_for_opening_ms": [round((x["inject_s"] - x["arrive_s"]) * 1000) for x in r["injected"]],
            "inject_to_heard_ms": None if heard is None else round((heard - r["injected"][0]["inject_s"]) * 1000),
            "overlapped_user": [x["user_talking"] for x in r["injected"]],
            "step_ms": {"p50": float(np.percentile(steps, 50)), "p95": float(np.percentile(steps, 95)),
                        "max": float(steps.max()), "over_80ms": int((steps > 80).sum()), "n": int(len(steps))},
        }
        if "two" in trial["kind"] and all(row["exact"]):
            t = asr["text"].lower()
            row["order_ok"] = t.find(trial["facts"][0]["name"].lower()) < t.find(trial["facts"][1]["name"].lower())
        rows.append(row)
        trace("eval", "trial.scored", trial=trial["id"], meta={k: row[k] for k in ("kind", "exact", "inject_to_heard_ms")})
        if saved.get(trial["kind"], 0) < a.keep_audio:
            saved[trial["kind"]] = saved.get(trial["kind"], 0) + 1
            stereo = np.stack([r["input"][: len(r["output"])], r["output"]], axis=1)
            write_wav(a.out / f"{trial['id']}.wav", r["output"])
            np.save(a.out / f"{trial['id']}.stereo.npy", stereo.astype(np.float16))
        (a.out / "results.json").write_text(json.dumps({"seed": a.seed, "elapsed_s": time.monotonic() - t0, "rows": rows}, indent=1))
        print(json.dumps({k: row[k] for k in ("id", "exact", "wait_for_opening_ms", "inject_to_heard_ms")}),
              "|", asr["text"][:140], flush=True)
    (a.out / "results.json").write_text(json.dumps({"seed": a.seed, "elapsed_s": time.monotonic() - t0, "rows": rows}, indent=1))


if __name__ == "__main__":
    main()
