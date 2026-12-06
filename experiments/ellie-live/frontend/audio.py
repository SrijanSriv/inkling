"""Synthetic speech in, transcripts out. Everything stays on this machine."""
import json
import subprocess
import tempfile
from pathlib import Path

import numpy as np

RATE = 24000
WHISPER_MODEL = Path.home() / "models/ellie-live/whisper/ggml-large-v3-turbo-q5_0.bin"


def say(text: str, voice: str = "Samantha", rate: int = RATE) -> np.ndarray:
    with tempfile.TemporaryDirectory() as d:
        aiff = Path(d) / "s.aiff"
        subprocess.run(["say", "-v", voice, "-o", str(aiff), text], check=True)
        raw = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(aiff), "-ac", "1", "-ar", str(rate),
                              "-f", "f32le", "-"], check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype=np.float32).copy()


def write_wav(path: Path, pcm: np.ndarray, rate: int = RATE) -> None:
    pcm16 = (np.clip(pcm, -1, 1) * 32767).astype("<i2")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "s16le", "-ar", str(rate), "-ac", "1", "-i", "-", str(path)],
                   input=pcm16.tobytes(), check=True)


def transcribe(pcm: np.ndarray, rate: int = RATE, language: str = "en") -> dict:
    """Whisper large-v3-turbo (whisper.cpp, Metal). Returns text and segments with start/end seconds."""
    with tempfile.TemporaryDirectory() as d:
        wav = Path(d) / "a.wav"
        pcm16 = (np.clip(pcm, -1, 1) * 32767).astype("<i2")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "s16le", "-ar", str(rate), "-ac", "1", "-i", "-",
                        "-ar", "16000", str(wav)], input=pcm16.tobytes(), check=True)
        subprocess.run(["whisper-cli", "-m", str(WHISPER_MODEL), "-f", str(wav), "-l", language, "-oj", "-of",
                        str(Path(d) / "out"), "-np", "-ml", "1"], check=True, capture_output=True)
        out = json.loads((Path(d) / "out.json").read_text())
    segs = [{"start": s["offsets"]["from"] / 1000, "end": s["offsets"]["to"] / 1000, "text": s["text"]}
            for s in out["transcription"]]
    return {"text": "".join(s["text"] for s in segs).strip(), "segments": segs}
