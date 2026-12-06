"""Architecture A's voice layer on this Mac, per user turn: endpoint detection, final ASR, first TTS audio.

The LLM stage is deliberately excluded (Ellie's model is measured separately); the sum is the floor a cascade
adds around whatever the model takes. Audio clock for endpointing (deterministic), wall clock for compute.
Needs whisper-server running: whisper-server -m ~/models/ellie-live/whisper/ggml-large-v3-turbo-q5_0.bin --port 8178
Run: .venv/bin/python bench_turn.py --out ../results/cascade-<date>.json
"""
import argparse
import http.client
import io
import json
import re
import subprocess
import time
import uuid
import wave
from pathlib import Path

import numpy as np
import torch
import espeak_fix  # noqa: F401
from kokoro import KPipeline
from silero_vad import load_silero_vad

SR = 16000
CHUNK = 512  # 32 ms, Silero's window at 16 kHz
VOICES = ["Samantha", "Aman", "Tara", "Rishi"]
# "|" marks a 700 ms hesitation inside the turn: an endpoint there is premature.
UTTERANCES = [
    "What's the weather like this evening?", "Remind me to call Mum at six.", "Can you find a quiet cafe near Indiranagar?",
    "How long does it take to boil an egg?", "I want to book a table for, | um, four people.", "Add oat milk and bananas to the shopping list.",
    "What did Priya say about the trip?", "Play something calm.", "So I was thinking, | maybe we could leave a bit earlier tomorrow.",
    "Is the twenty seventh a Tuesday?", "Tell me a quick joke.", "Can you check my email from the bank?",
    "Set a timer for twelve minutes.", "Who won the match last night?", "Translate good morning into Hindi.",
    "Actually, wait, | make that Thursday instead.", "How far is the airport from here?", "Read me my next meeting.",
    "Send Rahul the address.", "What's two hundred and forty divided by six?", "Hmm, | I'm not sure, what do you think?",
    "Find me a recipe with paneer and spinach.", "When does the pharmacy close?", "Book a cab to Koramangala at nine.",
    "Okay, that's all for now, thanks.",
]
REPLY = "Sure, one second."


def say16(text: str, voice: str) -> np.ndarray:
    parts = []
    for i, piece in enumerate(text.split("|")):
        aiff = Path(f"/tmp/ellie-say-{uuid.uuid4().hex}.aiff")
        subprocess.run(["say", "-v", voice, "-o", str(aiff), piece.strip()], check=True)
        raw = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(aiff), "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
                             check=True, capture_output=True).stdout
        aiff.unlink()
        a = np.frombuffer(raw, dtype=np.float32)
        nz = np.nonzero(np.abs(a) > 0.01)[0]
        parts.append(a[nz[0]:nz[-1] + 1] if len(nz) else a)
        if i < text.count("|"):
            parts.append(np.zeros(int(0.7 * SR), np.float32))
    return np.concatenate(parts)


def wav_bytes(a: np.ndarray) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((np.clip(a, -1, 1) * 32767).astype("<i2").tobytes())
    return buf.getvalue()


def asr(a: np.ndarray, port: int) -> tuple[str, float]:
    boundary = uuid.uuid4().hex
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.wav\"\r\nContent-Type: audio/wav\r\n\r\n".encode()
            + wav_bytes(a) + f"\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"temperature\"\r\n\r\n0\r\n--{boundary}--\r\n".encode())
    t = time.perf_counter()
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    c.request("POST", "/inference", body, {"Content-Type": f"multipart/form-data; boundary={boundary}"})
    text = json.loads(c.getresponse().read())["text"].strip()
    return text, (time.perf_counter() - t) * 1000


def wer(ref: str, hyp: str) -> float:
    norm = lambda s: re.sub(r"[^a-z0-9' ]", " ", s.lower().replace("|", " ")).split()
    r, h = norm(ref), norm(hyp)
    d = np.arange(len(h) + 1)
    for i in range(1, len(r) + 1):
        prev, d[0] = d.copy(), i
        for j in range(1, len(h) + 1):
            d[j] = min(prev[j] + 1, d[j - 1] + 1, prev[j - 1] + (r[i - 1] != h[j - 1]))
    return d[len(h)] / max(1, len(r))


def endpoint(vad, a: np.ndarray, silence_ms: int, threshold: float = 0.5) -> tuple[float | None, float, list[float]]:
    """Feeds the turn plus 2 s of silence; returns (endpoint time on the audio clock, compute ms per chunk p50, early ends)."""
    vad.reset_states()
    x = np.concatenate([np.zeros(int(0.3 * SR), np.float32), a, np.zeros(2 * SR, np.float32)])
    speech_end = 0.3 + len(a) / SR
    need, quiet, started, fired, early, cost = silence_ms / 32, 0, False, None, [], []
    for i in range(0, len(x) - CHUNK, CHUNK):
        t = time.perf_counter()
        p = vad(torch.from_numpy(x[i:i + CHUNK]), SR).item()
        cost.append((time.perf_counter() - t) * 1000)
        now = (i + CHUNK) / SR
        if p >= threshold:
            started, quiet = True, 0
        elif started:
            quiet += 1
            if quiet >= need:
                if now < speech_end - 0.05:
                    early.append(now)
                    quiet, started = 0, False
                elif fired is None:
                    fired = now
                    break
    return (None if fired is None else (fired - speech_end) * 1000), float(np.median(cost)), early


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--port", type=int, default=8178)
    ap.add_argument("--silence-ms", type=int, nargs="+", default=[300, 500])
    a = ap.parse_args()
    vad = load_silero_vad()
    tts = KPipeline(lang_code="a", device="mps", repo_id="hexgrad/Kokoro-82M")
    for _ in range(3):
        next(iter(tts(REPLY, voice="af_heart")))
    warm = say16("Warming up the recognizer.", "Samantha")
    for _ in range(3):
        asr(warm, a.port)
    turns = [(u, v) for u in UTTERANCES for v in VOICES]
    rows = []
    for k, (text, voice) in enumerate(turns):
        audio = say16(text, voice)
        ends = {ms: endpoint(vad, audio, ms) for ms in a.silence_ms}
        hyp, asr_ms = asr(audio, a.port)
        t = time.perf_counter(); next(iter(tts(REPLY, voice="af_heart"))); tts_ms = (time.perf_counter() - t) * 1000
        rows.append({"text": text, "voice": voice, "has_pause": "|" in text, "hyp": hyp, "wer": wer(text, hyp), "asr_ms": asr_ms, "tts_first_ms": tts_ms,
                     "endpoint": {str(ms): {"delay_ms": e[0], "vad_chunk_ms": e[1], "premature": len(e[2])} for ms, e in ends.items()}})
        print(k, voice, f"asr {asr_ms:.0f} ms  tts {tts_ms:.0f} ms  wer {rows[-1]['wer']:.2f}",
              {ms: (None if e[0] is None else round(e[0]), len(e[2])) for ms, e in ends.items()}, hyp[:60], flush=True)
    stages = {"final ASR (whisper turbo, Metal)": [r["asr_ms"] for r in rows], "TTS first audio (Kokoro, Metal)": [r["tts_first_ms"] for r in rows]}
    for ms in a.silence_ms:
        d = [r["endpoint"][str(ms)]["delay_ms"] for r in rows if r["endpoint"][str(ms)]["delay_ms"] is not None]
        stages[f"endpoint after speech end ({ms} ms silence rule)"] = d
        stages[f"voice layer total ({ms} ms rule, excl. LLM)"] = [r["endpoint"][str(ms)]["delay_ms"] + r["asr_ms"] + r["tts_first_ms"]
                                                                   for r in rows if r["endpoint"][str(ms)]["delay_ms"] is not None]
    a.out.write_text(json.dumps({"rows": rows, "stages_ms": stages, "reply": REPLY,
                                 "premature_endpoints": {ms: sum(r["endpoint"][str(ms)]["premature"] > 0 for r in rows if r["has_pause"]) for ms in a.silence_ms},
                                 "turns_with_pause": sum(r["has_pause"] for r in rows), "mean_wer": float(np.mean([r["wer"] for r in rows])),
                                 "detail": "synthetic macOS voices (1 US: Samantha; 3 Indian English: Aman, Tara, Rishi), 25 sentences each; endpoint on audio clock; ASR and TTS warm, wall clock"},
                                indent=1))


if __name__ == "__main__":
    main()
