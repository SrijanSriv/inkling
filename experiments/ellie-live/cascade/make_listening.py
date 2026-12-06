"""Blind A/B pairs: Moshi speaking an injected backend result in-session vs Kokoro speaking the same sentence.
Run after exp_inject: .venv/bin/python make_listening.py ../results/inject-<date> ../results
"""
import json, subprocess, sys
from pathlib import Path
import numpy as np
import espeak_fix  # noqa: F401
from kokoro import KPipeline

run, results = Path(sys.argv[1]), Path(sys.argv[2])
out = results / "listening"; out.mkdir(parents=True, exist_ok=True)
rows = {r["id"]: r for r in json.loads((run / "results.json").read_text())["rows"]}
tts = KPipeline(lang_code="a", device="mps", repo_id="hexgrad/Kokoro-82M")
pairs = []
for wav in sorted(run.glob("*.wav")):
    r = rows.get(wav.stem)
    if not r or not r["injected"]:
        continue
    t0 = max(0.0, r["injected"][0]["inject_s"] - 0.5)
    moshi = out / f"{wav.stem}-moshi.wav"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-ss", f"{t0:.2f}", "-t", "6", "-i", str(wav), str(moshi)], check=True)
    audio = np.concatenate([x.audio.numpy() for x in tts(r["injected"][0]["text"], voice="am_michael")])
    kok = out / f"{wav.stem}-kokoro.wav"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "f32le", "-ar", "24000", "-ac", "1", "-i", "-", str(kok)],
                   input=audio.astype(np.float32).tobytes(), check=True)
    pairs.append({"id": wav.stem, "prompt": f"The assistant reports: \"{r['injected'][0]['text']}\"",
                  "a": {"file": f"listening/{moshi.name}", "label": "Moshi 7B q4, result injected into its live session"},
                  "b": {"file": f"listening/{kok.name}", "label": "Kokoro 82M (cascade TTS), same sentence"},
                  "config": {"run": run.name, "trial": wav.stem, "kokoro_voice": "am_michael", "moshi": "moshiko-mlx-q4@18e4df76"}})
(out / "pairs.json").write_text(json.dumps(pairs, indent=1))
print(len(pairs), "pairs")
