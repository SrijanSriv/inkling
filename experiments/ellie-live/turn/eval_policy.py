"""Turn policy v2 on the 100 synthetic turns, with and without the transcript vote.

The transcript vote uses the words spoken before each moment (the reference text), standing in for the streaming
transcript; the iPhone streamer's word error rate on these turns was 8-12%, so this is an upper bound.
Run: .venv/bin/python eval_policy.py ../iphone/Bench/turns ../results/turn-policy-<date>.json
"""
import ast
import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
import torch

from eval_synthetic import MODEL
from policy import Phase, Rules, TurnPolicy
from turn import FRAME, FRAME_MS, SR, TurnDetector


def hesitation_prefixes() -> dict[str, str]:
    """Maps each turn text (as in the manifest) to the words said before its hesitation."""
    src = (Path(__file__).parent.parent / "cascade/bench_turn.py").read_text()
    utts = next(ast.literal_eval(n.value) for n in ast.walk(ast.parse(src))
                if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "UTTERANCES")
    return {u.replace("|", "").replace("  ", " "): u.split("|")[0].strip() for u in utts if "|" in u}


def growing(text: str, i: int, end: int) -> str:
    """The words said so far, revealed evenly over the turn: a recognizer's transcript grows, it is not known
    up front. Needed by the unchanged-transcript rule, which a full-sentence stand-in would trip at once."""
    words = text.split()
    k = min(len(words), int(len(words) * (i + FRAME) / max(end, 1)) + 1)
    return " ".join(words[:k])


def run(det: TurnDetector, rules: Rules, turns, audio, prefixes, use_text: bool, grow: bool = False) -> dict:
    rows = []
    for t, a in zip(turns, audio):
        det.reset()
        pol = TurnPolicy(rules)
        pause = t["pauses"][0] if t["pauses"] else None
        soft, hard, cancelled = None, None, 0
        for i in range(0, len(a) - FRAME + 1, FRAME):
            fr = a[i:i + FRAME]
            det.audio.append(fr)
            speech = det.vad(torch.from_numpy(fr), SR).item() >= 0.5
            text = None
            if use_text:
                text = prefixes.get(t["text"], "") if pause and i < t["speech_end"] - FRAME and i >= pause[0] else t["text"]
                if grow:
                    if not pause:
                        text = growing(t["text"], i, t["speech_end"])
                    else:
                        # Before the pause the prefix grows; during it, it stands; after it, the rest grows on.
                        pre = prefixes.get(t["text"], "")
                        rest = t["text"][len(pre):].strip()
                        if i < pause[0]:
                            text = growing(pre, i, pause[0])
                        elif i < pause[1]:
                            text = pre
                        else:
                            text = (pre + " " + growing(rest, i - pause[1], t["speech_end"] - pause[1])).strip()
            prob = det.smart_turn() if pol.wants_check() and not speech else None
            e = pol.frame(speech, FRAME_MS, prob, text)
            ms = (i + FRAME) * 1000 // SR
            if e and e.phase is Phase.SOFT_END and soft is None:
                soft = ms
            if e and e.phase is Phase.LISTENING and "cancelled" in e.reason:
                cancelled += 1
            if e and e.phase is Phase.HARD_END:
                hard = (ms, e.reason)
                break
        end = t["speech_end"] * 1000 // SR
        rows.append({"file": t["file"], "has_pause": bool(pause), "speech_end_ms": end, "soft_ms": soft,
                     "hard_ms": None if hard is None else hard[0], "hard_reason": None if hard is None else hard[1],
                     "soft_cancelled": cancelled})
    ok = [r for r in rows if r["hard_ms"] is not None and r["hard_ms"] >= r["speech_end_ms"]]
    cut = [r for r in rows if r["hard_ms"] is not None and r["hard_ms"] < r["speech_end_ms"]]
    hard_lat = [r["hard_ms"] - r["speech_end_ms"] for r in ok]
    soft_lat = [r["soft_ms"] - r["speech_end_ms"] for r in ok if r["soft_ms"] is not None and r["soft_ms"] >= r["speech_end_ms"]]
    pct = lambda v: {"p50": float(np.percentile(v, 50)), "p90": float(np.percentile(v, 90)), "n": len(v)} if v else None
    return {"cut_off": len(cut), "cut_off_in_hesitation": sum(r["has_pause"] for r in cut),
            "never_ended": sum(r["hard_ms"] is None for r in rows), "hard_end_after_speech_ms": pct(hard_lat),
            "soft_end_after_speech_ms": pct(soft_lat), "soft_ends_cancelled": sum(r["soft_cancelled"] for r in rows),
            "rows": rows}


def main():
    src, out = Path(sys.argv[1]), Path(sys.argv[2])
    turns = json.loads((src / "manifest.json").read_text())["turns"]
    audio = [sf.read(src / t["file"], dtype="float32")[0] for t in turns]
    prefixes = hesitation_prefixes()
    det = TurnDetector(model_path=MODEL)
    results = []
    for hard_prob in (0.7, 0.85):
        for use_text, grow, stale in ((False, False, True), (True, False, False), (True, True, False), (True, True, True)):
            rules = Rules(hard_prob=hard_prob, stale_ms=1500 if stale else 10**9)
            r = run(det, rules, turns, audio, prefixes, use_text, grow)
            name = f"v2 hard>={hard_prob}" + (" + transcript vote" if use_text else "") + (" (growing)" if grow else "") + (" + unchanged-transcript end" if stale and use_text else "")
            results.append({"policy": name, "rules": rules.__dict__, **r})
            h, s = r["hard_end_after_speech_ms"], r["soft_end_after_speech_ms"]
            print(f'{name:36} cut {r["cut_off"]:2} (hes {r["cut_off_in_hesitation"]:2}/16)  hard end p50 {h["p50"]:5.0f} p90 {h["p90"]:5.0f}'
                  f'  soft end p50 {s["p50"] if s else float("nan"):5.0f}  soft cancelled {r["soft_ends_cancelled"]}', flush=True)
    out.write_text(json.dumps({"model": "smart-turn-v3.2-cpu.onnx @f766f81d", "results": results}, indent=1))


if __name__ == "__main__":
    main()
