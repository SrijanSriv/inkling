"""Smart Turn v3.2 on one shard of its own test set (pipecat-ai/smart-turn-data-v3.1-test), English and Hindi.

Each clip stops at a point labelled complete or incomplete. The detector checks after 200 ms of silence, so each
clip gets 200 ms of silence appended, as at that check. Reports accuracy and the error that matters for each label:
an incomplete clip called complete is a cut-off; a complete clip called incomplete means waiting for the ceiling.
Run: .venv/bin/python eval_real.py <parquet> ../results/turn-real-<date>.json
"""
import io
import json
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
import soundfile as sf

from eval_synthetic import MODEL
from turn import SR, TurnDetector


def main():
    src, out = sys.argv[1], Path(sys.argv[2])
    t = pq.read_table(src).to_pylist()
    det = TurnDetector(model_path=MODEL)
    groups = defaultdict(list)
    for r in t:
        if r["language"] not in ("eng", "hin"):
            continue
        a, sr = sf.read(io.BytesIO(r["audio"]["bytes"]), dtype="float32")
        if a.ndim > 1:
            a = a.mean(axis=1)
        if sr != SR:
            a = np.interp(np.arange(0, len(a), sr / SR), np.arange(len(a)), a).astype(np.float32)
        det.audio = [a, np.zeros(SR // 5, np.float32)]
        p = det.smart_turn()
        kind = "human" if not r["synthetic"] else "synthetic"
        filler = "midfiller" if r["midfiller"] else ("endfiller" if r["endfiller"] else "no filler")
        row = (bool(r["endpoint_bool"]), p)
        for key in (r["language"], f'{r["language"]} {kind}', f'{r["language"]} {filler}'):
            groups[key].append(row)
    report = {}
    for key, rows in sorted(groups.items()):
        res = {}
        for th in (0.5, 0.7, 0.85):
            inc = [p for y, p in rows if not y]
            com = [p for y, p in rows if y]
            res[str(th)] = {"accuracy": float(np.mean([(p >= th) == y for y, p in rows])),
                            "incomplete_called_complete": float(np.mean([p >= th for p in inc])) if inc else None,
                            "complete_called_incomplete": float(np.mean([p < th for p in com])) if com else None,
                            "n_incomplete": len(inc), "n_complete": len(com)}
        report[key] = res
        r5 = res["0.5"]
        print(f'{key:22} n {len(rows):4}  acc {r5["accuracy"]:.3f}  cut-off rate {r5["incomplete_called_complete"]}  '
              f'wait rate {r5["complete_called_incomplete"]}')
    ms = np.array(det.turn_ms)
    out.write_text(json.dumps({"source": "pipecat-ai/smart-turn-data-v3.1-test@22b4ec79 data/train-00000-of-00009.parquet",
                               "model": "smart-turn-v3.2-cpu.onnx @f766f81d", "appended_silence_ms": 200,
                               "compute_ms": {"p50": float(np.median(ms)), "p95": float(np.percentile(ms, 95))},
                               "groups": report}, indent=1))


if __name__ == "__main__":
    main()
