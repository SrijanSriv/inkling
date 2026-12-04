"""Writes the cascade benchmark's 100 synthetic turns as 16 kHz mono WAV files plus a manifest, for the iPhone bench.

Each turn: 0.3 s silence, the speech, 2.5 s silence. The manifest gives where speech ends and where any hesitation is,
in samples, so the phone can score end-of-turn detection on the audio clock exactly as bench_turn.py does.
Run: .venv/bin/python export_turns.py ../iphone/Bench/turns
"""
import json
import sys
import wave
from pathlib import Path

import numpy as np

from bench_turn import SR, UTTERANCES, VOICES, say16

LEAD, TAIL = int(0.3 * SR), int(2.5 * SR)


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    turns = []
    for k, (text, voice) in enumerate((t, v) for v in VOICES for t in UTTERANCES):
        speech = say16(text, voice)
        pauses = []
        if "|" in text:
            # say16 puts exactly 0.7 s of zeros between the pieces; find that run.
            z = np.flatnonzero(speech == 0)
            runs = np.split(z, np.flatnonzero(np.diff(z) != 1) + 1)
            run = max(runs, key=len)
            pauses.append([LEAD + int(run[0]), LEAD + int(run[-1]) + 1])
        audio = np.concatenate([np.zeros(LEAD, np.float32), speech, np.zeros(TAIL, np.float32)])
        name = f"turn-{k:03d}.wav"
        with wave.open(str(out / name), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(SR)
            w.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
        turns.append({"file": name, "text": text.replace("|", "").replace("  ", " "), "voice": voice,
                      "speech_start": LEAD, "speech_end": LEAD + len(speech), "pauses": pauses, "samples": len(audio)})
    (out / "manifest.json").write_text(json.dumps({"sample_rate": SR, "turns": turns}, indent=1))
    print(len(turns), "turns,", sum(bool(t["pauses"]) for t in turns), "with a hesitation")


if __name__ == "__main__":
    main()
