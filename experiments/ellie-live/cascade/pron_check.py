"""Which written forms Kokoro (af_heart) says wrong: synthesize each line, transcribe it with Whisper, and compare
with what a person would say. Lines come from typical Gemini voice answers (times, money, units, abbreviations).

  .venv/bin/python pron_check.py [--normalised FILE]   (FILE: the same lines after the phone's speakable(), one per line)
"""
import argparse, json, re, subprocess, sys, tempfile
from pathlib import Path
import numpy as np, soundfile as sf
import espeak_fix  # noqa: F401
from kokoro import KPipeline
from num2words import num2words

# written form -> words a listener should hear (Whisper's spelling of them is compared loosely)
CASES = [
    ("The train leaves at 6:40pm.", "the train leaves at six forty pm"),
    ("It's 9:05 am in London.", "it's nine oh five am in london"),
    ("That costs ₹500.", "that costs five hundred rupees"),
    ("It's about $12.50 a month.", "it's about twelve dollars fifty a month"),
    ("Rain chance is 40%.", "rain chance is forty percent"),
    ("It's 28°C outside.", "it's twenty eight degrees outside"),
    ("The drive is 12 km.", "the drive is twelve kilometers"),
    ("It weighs 3 kg.", "it weighs three kilograms"),
    ("Take the 2nd left.", "take the second left"),
    ("It opens on Dec 6.", "it opens on december sixth"),
    ("Your flight is on 12/03.", "your flight is on the twelfth of march"),
    ("Pay with UPI.", "pay with upi"),
    ("GST is 18%.", "gst is eighteen percent"),
    ("Salt & pepper.", "salt and pepper"),
    ("Fruits, e.g. apples.", "fruits for example apples"),
    ("India vs Australia.", "india versus australia"),
    ("It's approx. 5 minutes.", "it's about five minutes"),
    ("Meet Dr. Rao at 3.", "meet doctor rao at three"),
    ("It's 1,250 steps.", "it's one thousand two hundred fifty steps"),
    ("Call 1800 200 3000.", "call one eight hundred two hundred three thousand"),
    ("Open 24/7.", "open twenty four seven"),
    ("Version 2.5 is out.", "version two point five is out"),
    ("Mon-Fri, 9-5.", "monday to friday nine to five"),
    ("About 1.2M people.", "about one point two million people"),
    ("It's ~20 minutes.", "it's about twenty minutes"),
    ("Ellie here.", "ellie here"),
    ("I read the email.", "i read the email"),
    ("Let's live it up.", "let's live it up"),
]
WHISPER = ["whisper-cli", "-m", str(Path.home() / "models/ellie-live/whisper/ggml-large-v3-turbo-q5_0.bin"), "-l", "en", "-nt", "-np"]
NUM = {w: i for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve".split())}


def words(n: str) -> str:
    n = n.replace(",", "")
    if "." in n:
        a, b = n.split(".", 1)
        return num2words(int(a or 0)) + " point " + " ".join(num2words(int(c)) for c in b)
    return num2words(int(n))


def norm(s):
    """Whisper writes "6:40 p.m.", "$12.50", "40%": spell those out so digits and words compare alike."""
    s = s.lower().replace("a.m.", "am").replace("p.m.", "pm").replace("%", " percent").replace("°", " degrees ")
    s = s.replace("&", " and ")
    s = re.sub(r"\$(\d+)\.(\d\d)", lambda m: f"{words(m[1])} dollars {words(m[2])}", s)
    s = re.sub(r"(\d+):(\d\d)", lambda m: words(m[1]) + ("" if m[2] == "00" else " oh " + words(m[2][1]) if m[2][0] == "0" else " " + words(m[2])), s)
    s = re.sub(r"\d[\d,]*(\.\d+)?", lambda m: " " + words(m[0]) + " ", s)
    s = s.replace("-", " ")
    s = re.sub(r"[^a-z' ]", " ", s)
    return " ".join(s.split())


def wer(a: str, b: str) -> float:
    a, b = a.split(), b.split()
    d = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        prev, d[0] = d[0], i
        for j, y in enumerate(b, 1):
            prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (x != y))
    return d[-1] / max(1, len(b))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--normalised")
    ap.add_argument("--json")
    a = ap.parse_args()
    texts = [c[0] for c in CASES]
    if a.normalised:
        texts = Path(a.normalised).read_text().splitlines()
    pipe = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M")
    rows = []
    with tempfile.TemporaryDirectory() as d:
        for (orig, want), text in zip(CASES, texts):
            audio = np.concatenate([np.asarray(r.audio) for r in pipe(text, voice="af_heart")])
            wav = Path(d) / "x.wav"
            sf.write(wav, np.concatenate([np.zeros(14400, np.float32), audio, np.zeros(14400, np.float32)]), 24000)
            heard = subprocess.run(WHISPER + ["-f", str(wav)], capture_output=True, text=True).stdout.strip()
            ok = wer(norm(heard), norm(want)) <= 0.15
            rows.append({"written": orig, "spoken": text, "heard": heard, "ok": ok})
            print(("ok  " if ok else "BAD ") + f"{text!r:42} -> {heard}")
    print(f"{sum(r['ok'] for r in rows)}/{len(rows)} heard as intended")
    if a.json:
        Path(a.json).write_text(json.dumps(rows, indent=1))


if __name__ == "__main__":
    main()
