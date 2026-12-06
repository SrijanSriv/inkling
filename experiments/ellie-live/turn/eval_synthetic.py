"""Scores end-of-turn policies on the 100 synthetic turns the Mac cascade and the iPhone bench used.

Per turn: where the policy ends the turn on the audio clock, relative to the true end of speech. An end before the
true end is a cut-off (16 turns have a 0.7 s hesitation, where a cut-off is the typical failure).
Run: .venv/bin/python eval_synthetic.py ../iphone/Bench/turns ../results/turn-synthetic-<date>.json
"""
import itertools
import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

from turn import Policy, State, TurnDetector

MODEL = str(Path.home() / "models/ellie-live/hf/hub/models--pipecat-ai--smart-turn-v3/snapshots/"
            "f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx")


def score(det: TurnDetector, turns, audio) -> dict:
    rows = []
    for t, a in zip(turns, audio):
        ds = det.run(a)
        end = next((d for d in ds if d.state is State.ENDED), None)
        speech_end_ms = t["speech_end"] * 1000 // 16000
        rows.append({"file": t["file"], "has_pause": bool(t["pauses"]), "speech_end_ms": speech_end_ms,
                     "end_ms": None if end is None else end.at_ms, "reason": None if end is None else end.reason,
                     "prob": None if end is None else end.prob})
    late = [r["end_ms"] - r["speech_end_ms"] for r in rows if r["end_ms"] is not None and r["end_ms"] >= r["speech_end_ms"]]
    cut = [r for r in rows if r["end_ms"] is not None and r["end_ms"] < r["speech_end_ms"]]
    return {"n": len(rows), "cut_off": len(cut), "cut_off_in_hesitation": sum(r["has_pause"] for r in cut),
            "never_ended": sum(r["end_ms"] is None for r in rows),
            "end_after_speech_ms": {"p50": float(np.percentile(late, 50)), "p90": float(np.percentile(late, 90)),
                                    "p95": float(np.percentile(late, 95)), "n": len(late)} if late else None,
            "by_smart_turn": sum(r["reason"] == "smart turn" for r in rows), "rows": rows}


def main():
    src, out = Path(sys.argv[1]), Path(sys.argv[2])
    turns = json.loads((src / "manifest.json").read_text())["turns"]
    audio = [sf.read(src / t["file"], dtype="float32")[0] for t in turns]
    det = TurnDetector(model_path=MODEL)
    results = []
    # Silence-only baselines: Smart Turn never says "end", the ceiling is the silence rule.
    for ms in (300, 500, 800):
        det.policy = Policy(end_prob=2.0, max_silence_ms=ms)
        results.append({"policy": f"silence {ms} ms", **score(det, turns, audio)})
    for prob, check, ceiling in itertools.product((0.3, 0.5, 0.7, 0.85), (200, 300), (1200, 1600)):
        det.policy = Policy(end_prob=prob, check_after_ms=check, max_silence_ms=ceiling)
        results.append({"policy": f"smart turn p>={prob}, first check {check} ms, ceiling {ceiling} ms",
                        "params": {"end_prob": prob, "check_after_ms": check, "max_silence_ms": ceiling},
                        **score(det, turns, audio)})
        r = results[-1]
        print(f'{r["policy"]:55} cut {r["cut_off"]:2} (hes {r["cut_off_in_hesitation"]:2}/16) '
              f'late p50 {r["end_after_speech_ms"]["p50"]:5.0f} p90 {r["end_after_speech_ms"]["p90"]:5.0f}', flush=True)
    ms = np.array(det.turn_ms)
    summary = {"smart_turn_compute_ms": {"p50": float(np.median(ms)), "p95": float(np.percentile(ms, 95)), "n": len(ms)},
               "model": "pipecat-ai/smart-turn-v3 smart-turn-v3.2-cpu.onnx @f766f81d", "results": results}
    out.write_text(json.dumps(summary, indent=1))
    for r in results[:3]:
        print(f'{r["policy"]:55} cut {r["cut_off"]:2} (hes {r["cut_off_in_hesitation"]:2}/16) late p50 {r["end_after_speech_ms"]["p50"]:5.0f}')
    print("smart turn compute", summary["smart_turn_compute_ms"])


if __name__ == "__main__":
    main()
