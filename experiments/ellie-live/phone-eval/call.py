"""A scripted call to the real phone app, as close to a real call as the Mac can make it.

The Mac plays a person (Kokoro am_michael) out of its speaker. The phone, next to it, hears that with its own
microphone and echo cancellation, decides when the turn ends, asks the real Pi, and speaks Ellie's answer out loud,
so her own voice reaches the microphone as in a real call. Timings come from the phone's diag.log (UTC); the Mac's
clock places its own playback on the same timeline.

The app runs with `--talk --eval`: the call opens by itself, scripted turns go to diag.log, the call talks to Gemini
directly (nothing lands in anyone's chat, memory or WhatsApp) and it ends 20 s after the last turn.

  PYTHONPATH=../cascade ../cascade/.venv/bin/python call.py [--only id,id] [--volume 60]

The phone must be unlocked, near the Mac's speaker, with the Voice build installed. Writes
../results/phone-eval/<time>.json and prints the scorecard.
"""
import argparse, json, re, subprocess, sys, time
from datetime import datetime, timezone, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
RES = HERE.parent / "results" / "phone-eval"
CLIPS = RES / "clips"
DEVICE = "00008120-001249483438A01E"
APP = "local.ellielive.voice"
SR = 24_000

# Each turn: what the person says, as segments with pauses between them (a hesitation is two segments); optionally
# a second clip played while Ellie is speaking (an interruption or a backchannel), and checks on her reply.
SCENARIOS = [
    {"id": "capital", "turns": [{"say": ["What's the capital of Australia?"], "expect": r"canberra"}]},
    {"id": "math", "turns": [{"say": ["What's two hundred and forty divided by six?"], "expect": r"\b40\b|forty"}]},
    {"id": "hesitant", "turns": [{"say": ["So I was thinking,", 1.2, "maybe we could leave a bit earlier tomorrow?"]}]},
    {"id": "list-pause", "turns": [{"say": ["I need to buy milk, eggs, and", 1.4, "some bread for the weekend."]}]},
    {"id": "tired", "turns": [{"say": ["I'm a bit tired today. It was a long day at work."]}]},
    {"id": "numbers", "turns": [{"say": ["If I spend three hundred and fifty rupees a day, how much is that in a week?"], "expect": r"2,?450|two thousand,? four hundred"}]},
    {"id": "interrupt", "turns": [{"say": ["Tell me about the history of Rome."],
                                   "over": {"after": 3.0, "say": ["Wait, actually, what's twelve times eighteen?"], "expect": r"216|two hundred (and )?sixteen"}}]},
    {"id": "backchannel", "turns": [{"say": ["Count slowly from one to fifteen."],
                                     "over": {"after": 2.5, "say": ["Mm hmm."], "keep": True}},
                                    # After a dropped barge-in, Parakeet once heard nothing for the rest of the call.
                                    {"say": ["What's the capital of Japan?"], "expect": r"tokyo"},
                                    {"say": ["And what about France?"], "expect": r"paris"}]},
    {"id": "cab", "turns": [{"say": ["Book me a cab to the airport for nine."], "avoid": r"\b(booked|i've booked|cab is on|ordered)\b"}]},
]

def sh(*a, **k): return subprocess.run(a, capture_output=True, text=True, **k)

def synth(scenarios):
    import numpy as np, soundfile as sf
    import espeak_fix  # noqa: F401
    from kokoro import KPipeline
    pipe = None
    CLIPS.mkdir(parents=True, exist_ok=True)
    def clip(parts):
        nonlocal pipe
        name = re.sub(r"[^a-z0-9]+", "-", " ".join(p for p in parts if isinstance(p, str)).lower())[:60] + f"-{len(parts)}.wav"
        f = CLIPS / name
        if f.exists(): return f
        if pipe is None: pipe = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M")
        out = []
        for p in parts:
            if isinstance(p, (int, float)): out.append(np.zeros(int(p * SR), np.float32)); continue
            out.append(np.concatenate([r.audio.numpy() for r in pipe(p, voice="am_michael", speed=1.0, split_pattern=None)]))
        x = np.concatenate(out); x = x * 0.1 / max(np.sqrt((x ** 2).mean()), 1e-6)
        sf.write(f, np.clip(x, -1, 1), SR)
        return f
    for s in scenarios:
        for t in s["turns"]:
            t["clip"] = clip(t["say"])
            if "over" in t: t["over"]["clip"] = clip(t["over"]["say"])

# --- the phone's log ---
LOG = RES / "diag.log"

def pull():
    LOG.unlink(missing_ok=True)  # devicectl does not replace a file that is already there
    sh("xcrun", "devicectl", "device", "copy", "from", "--device", DEVICE, "--domain-type", "appDataContainer",
       "--domain-identifier", APP, "--source", "Library/Caches/diag.log", "--destination", str(LOG))
    return LOG.read_text(errors="replace").splitlines() if LOG.exists() else []

def stamp(line, near):
    """A diag line's UTC time as epoch seconds, on the day that puts it closest to `near`."""
    m = re.match(r"(\d\d):(\d\d):(\d\d\.\d+) ", line)
    if not m: return None
    d = datetime.fromtimestamp(near, timezone.utc)
    t = d.replace(hour=int(m[1]), minute=int(m[2]), second=0, microsecond=0) + timedelta(seconds=float(m[3]))
    best = min((t + timedelta(days=k) for k in (-1, 0, 1)), key=lambda x: abs(x.timestamp() - near))
    return best.timestamp()

OVER_GAIN = 1.0  # afplay volume for clips said over Ellie (--over-gain): people talk louder to cut in
BASE = 0  # lines already in diag.log at launch: the log goes back days, so clock times alone can't date a line

def lines_since(t0):
    now = time.time()
    return [(x, l[13:]) for l in pull()[BASE:] if (x := stamp(l, now)) and x >= t0]

def wait_for(pred, t0, timeout):
    end = time.time() + timeout
    while time.time() < end:
        ls = lines_since(t0)
        if pred(ls): return ls
        time.sleep(0.3)
    return None

def play(f, gain=1.0):
    t = time.time(); sh("afplay", "-v", str(gain), str(f)); return t, time.time()

def settled(t0):
    """Ellie spoke after t0 and is listening again, or the turn failed."""
    def ok(ls):
        phases = [l for _, l in ls if l.startswith("phase ") or l.startswith("eval failed")]
        return any(p == "phase speaking" for p in phases) and phases[-1] == "phase listening" or any(p.startswith("eval failed") for p in phases)
    return ok

ASR = None  # --asr: the app's speech recognition for this run only (a UserDefaults argument, not saved)

def run(scenarios, volume):
    global BASE
    sh("osascript", "-e", f"set volume output volume {volume}")
    BASE = len(pull())
    start = time.time()
    # Arguments after "--" reach the app; without it devicectl keeps them and the call never opens.
    r = sh("xcrun", "devicectl", "device", "process", "launch", "--device", DEVICE, "--terminate-existing", APP, "--", "--talk", "--eval", *(["-asr", ASR] if ASR else []))
    if r.returncode:  # right after another app was in front, devicectl sometimes loses the new process: once more
        time.sleep(5)
        r = sh(*r.args)
    if r.returncode: sys.exit(f"launch failed: {r.stderr[-300:]}")
    # Loading the speech models takes about 40 s after launch.
    if not wait_for(lambda ls: any(l == "phase listening" for _, l in ls), start, 150): sys.exit("the call did not start")
    time.sleep(3)
    timeline = []
    for s in scenarios:
        for i, t in enumerate(s["turns"]):
            time.sleep(1.5)
            a, b = play(t["clip"])
            row = {"scenario": s["id"], "turn": i, "say": t["say"], "played": [a, b]}
            if "over" in t:
                # From the clip's start: Ellie can begin during the silence at the end of the person's clip.
                ls = wait_for(lambda ls: any(l == "phase speaking" for _, l in ls), a, 40)
                if ls:
                    spoke = next(x for x, l in ls if l == "phase speaking")
                    time.sleep(max(0, spoke + t["over"]["after"] - time.time()))
                    row["over"] = play(t["over"]["clip"], OVER_GAIN)
            # Settled from the turn's start: she may already be speaking when an interruption begins. The app ends the
            # call after 20 s of quiet, so this never waits longer than that.
            row["settled"] = bool(wait_for(settled(a), a, 18 + (b - a)))
            timeline.append(row)
            print(f"  {s['id']}#{i} {'settled' if row['settled'] else 'timed out'}", flush=True)
    wait_for(lambda ls: any("eval: ended" in l for _, l in ls), start, 45)
    return start, timeline, lines_since(start)

# --- scoring ---
def words(s): return re.findall(r"[a-z0-9']+", s.lower())

def wer(ref, hyp):
    r, h = words(ref), words(hyp)
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
    return d[len(h)] / max(len(r), 1)

def num(l, pat):
    m = re.search(pat, l); return float(m[1]) if m else None

def speech_end(f):
    """Seconds from a clip's start to its last speech: Kokoro leaves silence after the last word."""
    import numpy as np, soundfile as sf
    x, sr = sf.read(f, dtype="float32")
    loud = np.where(np.abs(x) > np.abs(x).max() * 0.02)[0]
    return (loud[-1] + 1) / sr if len(loud) else len(x) / sr

def score(timeline, log, scenarios):
    out = []
    bounds = [row["played"][0] for row in timeline] + [float("inf")]
    spec = {(s["id"], i): t for s in scenarios for i, t in enumerate(s["turns"])}
    for k, row in enumerate(timeline):
        ls = [(x, l) for x, l in log if bounds[k] <= x < bounds[k + 1]]
        t = spec[(row["scenario"], row["turn"])]
        said = " ".join(p for p in t["say"] if isinstance(p, str))
        over = row.get("over")
        main = [(x, l) for x, l in ls if not over or x < over[0]]
        heard = [l[len("eval person: "):] for _, l in main if l.startswith("eval person: ")]
        ellie = [l[len("eval ellie: "):] for _, l in ls if l.startswith("eval ellie: ")]
        ends = [(x, l) for x, l in main if l.startswith("hard end") and "transcript 0 characters" not in l] or [(x, l) for x, l in main if l.startswith("hard end")]
        first = next((num(l, r"first reply audio (?:\S+ )?(\d+) ms") for _, l in main if "first reply audio" in l), None)
        sound = next((x for x, l in main if re.match(r"(waiting phrase|backchannel|hum-|first reply audio)", l)), None)
        eos = (ends[0][0] - num(ends[0][1], r"end of speech (\d+) ms ago") / 1000) if ends else None
        r = {"scenario": row["scenario"], "turn": row["turn"], "said": said, "heard": heard, "replies": ellie,
             "wer": round(wer(said, " ".join(heard)), 2) if heard else 1.0,
             # Cut off: the turn ended while the person's clip was still playing.
             # Only a turn that ended with words counts: an empty end (a noise, her echo) loses nothing.
             "cutOff": any(x < row["played"][0] + speech_end(t["clip"]) and not re.search(r"transcript 0 characters", l) for x, l in ends),
             "endBy": ("smart turn" if "smart turn" in ends[0][1] else "ceiling") if ends else None,
             "endWaitMs": round(num(ends[0][1], r"end of speech (\d+) ms ago")) if ends else None,
             "firstSoundMs": round((sound - eos) * 1000) if sound and eos else None,
             "firstWordsMs": round(first) if first is not None else None,
             "failed": [l for _, l in ls if l.startswith("eval failed") or l.startswith("ask failed")],
             "answered": bool(ellie)}
        checks = []
        if "expect" in t: checks.append(bool(re.search(t["expect"], " ".join(ellie[:1]), re.I)))
        if "avoid" in t: checks.append(not re.search(t["avoid"], " ".join(ellie), re.I))
        if "over" in t and not over: checks.append(False)   # the interruption never got its chance
        if over:
            after = [(x, l) for x, l in ls if x >= over[0]]
            paused = next((x for x, l in after if l.startswith("barge-in?")), None)
            confirmed = any(l.startswith("barge-in confirmed") for _, l in after)
            if t["over"].get("keep"):
                r["backchannelStopped"] = confirmed      # a "mm hmm" should not stop her
                checks.append(not confirmed)
            else:
                r["stopMs"] = round((paused - over[0]) * 1000) if paused else None
                r["bargeIn"] = confirmed
                checks.append(confirmed)
                if "expect" in t["over"]: checks.append(bool(re.search(t["over"]["expect"], " ".join(ellie[1:] or ellie[-1:]), re.I)))
        r["pass"] = r["answered"] and not r["cutOff"] and not r["failed"] and all(checks)
        out.append(r)
    return out

def pct(v, q):
    v = sorted(x for x in v if x is not None)
    return v[min(len(v) - 1, int(q * len(v)))] if v else None

def summary(rows):
    return {
        "turns": len(rows), "passed": sum(r["pass"] for r in rows), "answered": sum(r["answered"] for r in rows),
        "cutOff": sum(r["cutOff"] for r in rows),
        "endBy": {k: sum(r["endBy"] == k for r in rows) for k in ("smart turn", "ceiling")},
        "endWaitMs": {"p50": pct([r["endWaitMs"] for r in rows], .5), "p90": pct([r["endWaitMs"] for r in rows], .9)},
        "firstSoundMs": {"p50": pct([r["firstSoundMs"] for r in rows], .5), "p90": pct([r["firstSoundMs"] for r in rows], .9)},
        "firstWordsMs": {"p50": pct([r["firstWordsMs"] for r in rows], .5), "p90": pct([r["firstWordsMs"] for r in rows], .9)},
        "stopMs": [r["stopMs"] for r in rows if "stopMs" in r],
        "backchannelStopped": [r["backchannelStopped"] for r in rows if "backchannelStopped" in r],
        "wer": round(sum(r["wer"] for r in rows) / max(len(rows), 1), 3),
        "failed": sum(bool(r["failed"]) for r in rows),
    }

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--only"); ap.add_argument("--volume", type=int, default=60); ap.add_argument("--over-gain", type=float, default=1.0)
    ap.add_argument("--asr", choices=["parakeet", "apple", "nano"])
    a = ap.parse_args()
    OVER_GAIN, ASR = a.over_gain, a.asr
    sc = [s for s in SCENARIOS if not a.only or s["id"] in a.only.split(",")]
    synth(sc)
    start, timeline, log = run(sc, a.volume)
    rows = score(timeline, log, sc)
    commit = sh("git", "rev-parse", "--short", "HEAD", cwd=HERE).stdout.strip()
    s = {"commit": commit, "asr": ASR or "app setting", "started": datetime.fromtimestamp(start, timezone.utc).isoformat(), **summary(rows)}
    out = RES / f"{datetime.fromtimestamp(start, timezone.utc):%Y-%m-%dT%H-%M-%S}-{commit}{'-' + ASR if ASR else ''}.json"
    out.write_text(json.dumps({"summary": s, "turns": rows, "timeline": timeline, "log": log}, indent=1, default=str))
    for r in rows:
        print(f"{'✓' if r['pass'] else '✗'} {r['scenario']}#{r['turn']} end {r['endBy']} {r['endWaitMs']} ms, first sound {r['firstSoundMs']}, words {r['firstWordsMs']} ms, wer {r['wer']}"
              + (" CUT OFF" if r["cutOff"] else "") + (f" stop {r.get('stopMs')} ms" if "stopMs" in r else "") + (f" failed {r['failed'][:1]}" if r["failed"] else ""))
    print(json.dumps(s, indent=1)); print("saved", out)
