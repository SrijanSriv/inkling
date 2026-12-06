"""Scores two injection runs the same way, side by side (moshiko vs PersonaPlex).
Content correct = place and digits heard in whisper's transcript of the model's audio (facts.score, as in exp_inject).
A hedge counts on the model's own text stream before the first injection, with split apostrophes rejoined.
Run: .venv/bin/python compare_inject.py ../results/inject-2026-12-04 ../results/inject-personaplex-2026-12-04
"""
import json
import re
import sys
from pathlib import Path

import numpy as np

STRICT = re.compile(r"\b(can't|cannot|can not|don't know|do not know|not sure|unable)\b")
WIDE = re.compile(r"\b(can't|cannot|can not|don't know|do not know|not sure|unable|sorry|not comfortable|don't have)\b")
KINDS = ["control", "opening", "during-opening", "during-immediate", "two-results"]


def before(row: dict) -> str:
    t = re.sub(r"\s+'\s*", "'", row["text_before_injection"].lower())
    return re.sub(r"\s+", " ", t)


def pct(xs, p):
    return round(float(np.percentile(xs, p))) if xs else None


def summary(run: Path) -> dict:
    rows = json.loads((run / "results.json").read_text())["rows"]
    out = {}
    for k in KINDS:
        rs = [r for r in rows if r["kind"] == k]
        parts = [p for r in rs for p in r["parts"]]
        heard = [r["inject_to_heard_ms"] for r in rs if r.get("inject_to_heard_ms") is not None]
        steps = [r["step_ms"]["p50"] for r in rs if r.get("step_ms")]
        out[k] = {"trials": len(rs), "results": len(parts),
                  "content": sum(p["place"] and p["digits"] for p in parts), "exact": sum(p["exact"] for p in parts),
                  "name": sum(p["name"] for p in parts),
                  "both": sum(all(p["place"] and p["digits"] for p in r["parts"]) for r in rs) if k == "two-results" else None,
                  "wait_p50": pct([w for r in rs for w in r["wait_for_opening_ms"]], 50),
                  "heard_n": len(heard), "heard_p50": pct(heard, 50), "heard_p95": pct(heard, 95),
                  "hedge_strict": sum(bool(STRICT.search(before(r))) for r in rs),
                  "hedge_wide": sum(bool(WIDE.search(before(r))) for r in rs),
                  "step_p50": pct(steps, 50)}
    return out


if __name__ == "__main__":
    runs = {Path(p).name: summary(Path(p)) for p in sys.argv[1:]}
    print(json.dumps(runs, indent=1))
