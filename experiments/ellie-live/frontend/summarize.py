"""Build results/summary.json for the dashboard from recorded results only. Missing measurements stay missing.
Run: .venv/bin/python summarize.py ../results
"""
import csv
import json
import platform
import re
import subprocess
import sys
import time
from importlib import metadata
from pathlib import Path

import numpy as np

R = Path(sys.argv[1] if len(sys.argv) > 1 else "../results").resolve()


def latest(pattern: str) -> Path | None:
    found = sorted(R.glob(pattern))
    return found[-1] if found else None


def pctl(xs, p):
    return float(np.percentile(xs, p)) if len(xs) else None


REFUSAL = re.compile(r"\b(can't|cannot|can not|don't know|do not know|not sure|unable)\b")


def metric(group, name, value, unit="", n=None, detail="", source=""):
    return {"group": group, "name": name, "value": value, "unit": unit, "n": n, "detail": detail, "source": source}


def envelope(pcm: np.ndarray, frame=1920) -> list[float]:
    pcm = pcm[: len(pcm) // frame * frame].reshape(-1, frame).astype(np.float32)
    return [round(float(x), 4) for x in np.sqrt((pcm ** 2).mean(axis=1))]


def environment() -> dict:
    sh = lambda *c: subprocess.run(c, capture_output=True, text=True).stdout.strip()
    versions = {}
    for pkg in ("mlx", "moshi_mlx", "rustymimi", "numpy"):
        try:
            versions[pkg] = metadata.version(pkg)
        except metadata.PackageNotFoundError:
            pass
    return {"machine": sh("sysctl", "-n", "hw.model"), "chip": sh("sysctl", "-n", "machdep.cpu.brand_string"),
            "memory_gb": int(sh("sysctl", "-n", "hw.memsize")) / 2 ** 30, "os": platform.mac_ver()[0],
            "power": sh("pmset", "-g", "batt").splitlines()[0], "python": platform.python_version(), **versions,
            "moshi_weights": "kyutai/moshiko-mlx-q4@18e4df760a34d5977a34517d7d1580e07acbb2f1",
            "asr_judge": "whisper.cpp ggml-large-v3-turbo-q5_0 sha256 394221709cd5"}


def injection(path: Path, metrics: list) -> dict:
    rows = json.loads(path.read_text())["rows"]
    trials, kinds = [], {}
    for r in rows:
        npy = path.parent / f"{r['id']}.stereo.npy"
        st = np.load(npy).astype(np.float32) if npy.exists() else None
        inject = [x["inject_s"] for x in r["injected"]]
        total = r.get("total_s") or (len(st) / 24000 if st is not None else (max(inject, default=0) + 8))
        trials.append({"id": r["id"], "kind": r["kind"], "voice": r["voice"], "delay_s": r["delay_s"], "facts": r["facts"],
                       "transcript": r["transcript"], "exact": r["exact"], "total_s": total, "frame_s": 0.08,
                       "arrive_s": [x["arrive_s"] for x in r["injected"]], "inject_s": inject,
                       "heard_s": inject[0] + r["inject_to_heard_ms"] / 1000 if r.get("inject_to_heard_ms") is not None else None,
                       "env_user": envelope(st[:, 0]) if st is not None else None,
                       "env_bot": envelope(st[:, 1]) if st is not None else None,
                       "audio": f"{path.parent.name}/{r['id']}.wav" if (path.parent / f"{r['id']}.wav").exists() else None})
        kinds.setdefault(r["kind"], []).append(r)
    by_kind = []
    for k, rs in kinds.items():
        parts = [p for r in rs for p in r["parts"]]
        waits = [w for r in rs for w in r["wait_for_opening_ms"]]
        heard = [r["inject_to_heard_ms"] for r in rs if r.get("inject_to_heard_ms") is not None]
        over = [o for r in rs for o in r["overlapped_user"]]
        by_kind.append({"kind": k, "n": len(rs), "results": len(parts),
                        "exact": np.mean([p["exact"] for p in parts]), "content": np.mean([p["place"] and p["digits"] for p in parts]),
                        "name": np.mean([p["name"] for p in parts]), "wait_ms_p50": pctl(waits, 50), "heard_ms_p50": pctl(heard, 50),
                        "heard_ms_p95": pctl(heard, 95), "overlap": np.mean(over) if over else None,
                        "unplaced": sum(len(r["unplaced"]) for r in rs),
                        "refusal": float(np.mean([bool(REFUSAL.search(r["transcript"].lower())) for r in rs]))})
    g = "Backend result injection (Moshi, frame-clocked)"
    k = {b["kind"]: b for b in by_kind}
    if "control" in k:
        metrics.append(metric(g, "control: fact spoken without injection", k["control"]["content"], "%", k["control"]["results"],
                              "place+digits found in Moshi's speech with no result injected; should be 0", path.name))
    for name in ("opening", "during-opening", "during-immediate", "two-results"):
        if name in k:
            b = k[name]
            metrics.append(metric(g, f"{name}: result content spoken correctly", b["content"], "%", b["results"],
                                  f"exact incl. name {b['exact'] * 100:.0f}%", path.name))
    if "opening" in k:
        metrics.append(metric(g, "injection → place word heard, p50", k["opening"]["heard_ms_p50"], "ms", k["opening"]["n"],
                              f"p95 {k['opening']['heard_ms_p95']:.0f} ms; includes speaking the name first" if k["opening"]["heard_ms_p95"] else "", path.name))
    if "two-results" in k:
        two = [r for r in kinds["two-results"] if all(p["place"] and p["digits"] for p in r["parts"])]
        metrics.append(metric(g, "two results: both spoken", len(two) / len(kinds["two-results"]), "%", len(kinds["two-results"]), "", path.name))
    return {"by_kind": by_kind, "trials": trials}


def main():
    metrics, distributions = [], []
    out = {"generated_wall": int(time.time() * 1000), "environment": environment(), "metrics": metrics, "distributions": distributions}
    if (p := latest("moshi-steps-*.json")):
        d = json.loads(p.read_text())
        g = "Native speech-to-speech (Moshi 7B q4, MLX, this Mac)"
        for part in ("lm_ms", "step_ms"):
            v = d[part]
            metrics.append(metric(g, f"{part.replace('_ms', '')} p50 per 80 ms frame", pctl(v, 50), "ms", len(v), f"p95 {pctl(v, 95):.1f} ms", p.name))
            distributions.append({"name": f"Moshi {part.replace('_ms', '')} time per frame", "unit": "ms", "values": v, "deadline": 80,
                                  "detail": d.get("detail", "")})
        metrics.append(metric(g, "frames over the 80 ms deadline", float(np.mean(np.array(d["step_ms"]) > 80)), "%", len(d["step_ms"]),
                              "pipelined codec would leave the LM alone on the critical path", p.name))
        if "load_s" in d:
            metrics.append(metric(g, "warm model load", d["load_s"], "s", 1, "weights already in page cache", p.name))
        if "peak_rss_gb" in d:
            metrics.append(metric(g, "peak resident memory", d["peak_rss_gb"], "GB", 1, "", p.name))
    if (p := latest("turns-*/results.json")):
        rows = json.loads(p.read_text())["rows"]
        g = "Native turn-taking (Moshi, frame-clocked; own synthetic subset, not official FDB)"
        by = lambda t: [r for r in rows if r["task"] == t and "skipped" not in r]
        if (x := by("pause")):
            metrics.append(metric(g, "took the turn during a 1.5 s hesitation", float(np.mean([r["took_turn_in_pause"] for r in x])), "%", len(x), "lower is better", p.name))
        if (x := [r["onset_ms"] for r in by("respond") if r["onset_ms"] is not None]):
            metrics.append(metric(g, "response onset after user speech end, p50", pctl(x, 50), "ms", len(x),
                                  f"p90 {pctl(x, 90):.0f} ms; model timing only, this Mac cannot run it live", p.name))
            distributions.append({"name": "Moshi response onset after user speech end (frame-clocked)", "unit": "ms", "values": x})
        if (x := [r for r in by("interrupt") if r["stop_ms"] is not None]):
            metrics.append(metric(g, "interruption: stop after user cuts in, p50", pctl([r["stop_ms"] for r in x], 50), "ms", len(x),
                                  f"not a valid test: uninterrupted moshi also stopped within {pctl([r['uninterrupted_stop_ms'] or 0 for r in x], 50):.0f} ms", p.name))
        if (x := by("backchannel")):
            metrics.append(metric(g, "kept talking through a user mm-hmm", float(np.mean([r["kept_talking"] for r in x])), "%", len(x), "not a valid test: moshi stops within about 400 ms anyway", p.name))
    if (p := latest("inject-2026-*/results.json")):
        out["injection"] = injection(p, metrics)
    for dev in ("cpu", "mps"):
        if (p := latest(f"tts-kokoro-{dev}-*.json")):
            d = json.loads(p.read_text())
            g = "Cascade TTS (Kokoro 82M, this Mac)"
            for sent, row in d["rows"].items():
                if len(sent) == 37:
                    metrics.append(metric(g, f"{dev}: first audio, 37-char clause, p50", row["first_audio_ms"]["p50"], "ms", row["first_audio_ms"]["n"],
                                          f"p95 {row['first_audio_ms']['p95']:.0f} ms, RTF {row['rtf']['p50']:.2f}", p.name))
                if "raw_first_audio_ms" in row and len(sent) == 37:
                    distributions.append({"name": f"Kokoro {dev} first audio, 37-char clause", "unit": "ms", "values": row["raw_first_audio_ms"],
                                          "detail": "time until the first audio chunk of the clause is synthesized (warm)"})
    if (p := latest("cascade-*.json")):
        d = json.loads(p.read_text())
        g = "Cascade voice layer (endpoint → ASR → TTS, no LLM)"
        for stage, v in d["stages_ms"].items():
            metrics.append(metric(g, f"{stage} p50", pctl(v, 50), "ms", len(v), f"p95 {pctl(v, 95):.0f} ms", p.name))
            distributions.append({"name": f"cascade {stage}", "unit": "ms", "values": v, "detail": d.get("detail", "")})
    if (p := R / "listening" / "pairs.json").exists():
        out["listening"] = json.loads(p.read_text())
    if (p := R / "ratings.jsonl").exists():
        ratings = [json.loads(l) for l in p.read_text().splitlines() if l.strip()]
        per = {}
        for r in ratings:
            for side in ("A", "B"):
                per.setdefault(r["systems"][side], []).append(r["scores"][side].get("naturalness"))
        for system, v in per.items():
            v = [x for x in v if x]
            metrics.append(metric("Listening lab (your blind ratings)", f"naturalness: {system}", float(np.mean(v)) if v else None, "/5", len(v), "", "ratings.jsonl"))
    (R / "summary.json").write_text(json.dumps(out, default=float))
    with (R / "summary.csv").open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["group", "name", "value", "unit", "n", "detail", "source"])
        w.writeheader(); w.writerows(metrics)
    print(f"{len(metrics)} metrics, {len(distributions)} distributions -> {R / 'summary.json'}")


if __name__ == "__main__":
    main()
