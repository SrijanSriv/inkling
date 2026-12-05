"""LFM2.5-Audio-1.5B as a quick-talk frontend, on this Mac's GPU.

Three tasks, each on Q4_0 and Q8_0, all input synthetic (macOS voices):
  qa      100 spoken questions with a checkable answer.
  memory  50 three-turn scenarios: a fact, a correction, a question. The fact and the correction arrive by
          voice or by text (the question is always spoken), so a failure can be put on hearing or on memory.
  inject  100 trials: a spoken request, then a backend result injected as text; the reply must carry it.
Every turn records time to first audio and simulated playback stalls. Every 5th qa/inject reply is also
transcribed (whisper) to check the spoken audio says what the text says.

  .venv/bin/python lfm_eval.py            # writes results/lfm-eval-<date>.jsonl
"""
import base64
import datetime
import json
import os
import random
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np

from audio import say, transcribe

MODELS = Path.home() / "models/lfm-audio"
SERVER = MODELS / "llama.cpp/build/bin/llama-liquid-audio-server"
PORT = 18142
SYSTEM = "Respond with interleaved text and audio."
VOICES = ["Samantha", "Daniel", "Karen", "Moira", "Rishi", "Tessa"]
OUT = Path(os.environ.get("LFM_OUT") or Path(__file__).parent.parent / "results" / f"lfm-eval-{datetime.date.today()}.jsonl")
rng = random.Random(7)
OUT.parent.mkdir(exist_ok=True)

NUM = {0: "zero", 1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 6: "six", 7: "seven", 8: "eight",
       9: "nine", 10: "ten", 11: "eleven", 12: "twelve", 13: "thirteen", 14: "fourteen", 15: "fifteen",
       16: "sixteen", 17: "seventeen", 18: "eighteen", 19: "nineteen", 20: "twenty"}


def answers(n: int) -> list[str]:
    return [str(n)] + ([NUM[n]] if n in NUM else [])


# ---------- task items ----------

def qa_items() -> list[dict]:
    items = []
    for _ in range(40):
        a, b = rng.randint(2, 12), rng.randint(2, 9)
        if rng.random() < 0.5:
            items.append({"q": f"What is {a} plus {b}?", "ok": answers(a + b)})
        else:
            a, b = max(a, b) + 3, min(a, b)
            items.append({"q": f"What is {a} minus {b}?", "ok": answers(a - b)})
    capitals = [("France", "paris"), ("Japan", "tokyo"), ("Italy", "rome"), ("Spain", "madrid"), ("Germany", "berlin"),
                ("Egypt", "cairo"), ("Canada", "ottawa"), ("Kenya", "nairobi"), ("Russia", "moscow"),
                ("Greece", "athens"), ("Portugal", "lisbon"), ("Norway", "oslo"), ("Ireland", "dublin"),
                ("China", "beijing"), ("Thailand", "bangkok"), ("Austria", "vienna"), ("Peru", "lima"),
                ("Sweden", "stockholm"), ("Poland", "warsaw"), ("Argentina", "buenos aires"), ("India", "delhi"),
                ("South Korea", "seoul"), ("Cuba", "havana"), ("Finland", "helsinki"), ("Hungary", "budapest"),
                ("Denmark", "copenhagen"), ("Belgium", "brussels"), ("Chile", "santiago"), ("Turkey", "ankara"),
                ("Vietnam", "hanoi")]
    items += [{"q": f"What is the capital of {c}?", "ok": [a]} for c, a in capitals]
    facts = [("How many days are in a week?", 7), ("How many legs does a spider have?", 8),
             ("How many months are in a year?", 12), ("How many sides does a triangle have?", 3),
             ("How many hours are in a day?", 24), ("How many legs does a dog have?", 4),
             ("How many minutes are in an hour?", 60), ("How many sides does a hexagon have?", 6),
             ("How many wheels does a bicycle have?", 2), ("How many continents are there?", 7),
             ("How many players are on a football team on the pitch?", 11), ("How many strings does a violin have?", 4),
             ("How many seconds are in a minute?", 60), ("How many letters are in the English alphabet?", 26),
             ("How many planets are in the solar system?", 8), ("How many days are in a leap year?", 366),
             ("How many sides does an octagon have?", 8), ("How many legs does an insect have?", 6),
             ("How many years are in a century?", 100), ("How many eggs are in a dozen?", 12)]
    items += [{"q": q, "ok": answers(a) + (["hundred"] if a == 100 else []) + (["sixty"] if a == 60 else [])
               + (["twenty-four", "twenty four"] if a == 24 else []) + (["twenty-six", "twenty six"] if a == 26 else [])
               + (["three hundred sixty-six", "three hundred and sixty-six"] if a == 366 else [])}
              for q, a in facts]
    negations = [("Name a fruit that is not red.", None)]  # not scored; kept out of the 100
    del negations
    for i, it in enumerate(items):
        it["voice"] = VOICES[i % len(VOICES)]
    return items[:100]


NAMES = ["Miso", "Biscuit", "Pepper", "Olive", "Juniper", "Mango", "Toby", "Luna", "Hazel", "Rocket", "Clementine",
         "Waffles", "Ziggy", "Nori", "Basil", "Pickles", "Dexter", "Maple", "Otis", "Peanut", "Ginger", "Bruno",
         "Sage", "Kiwi", "Rufus"]
THINGS = [("dog", "collar"), ("cat", "collar"), ("bike", "bell"), ("car", "roof"), ("parrot", "cage"),
          ("boat", "sail"), ("tortoise", "shell sticker"), ("rabbit", "hutch"), ("van", "door"), ("guitar", "strap")]
COLOURS = ["blue", "green", "red", "yellow", "purple", "orange", "black", "white", "pink", "brown"]


def memory_items() -> list[dict]:
    items = []
    for i in range(50):
        thing, part = THINGS[i % len(THINGS)]
        name = NAMES[i % len(NAMES)]
        c1, c2 = rng.sample(COLOURS, 2)
        items.append({
            "name": name, "c1": c1, "c2": c2, "thing": thing, "part": part, "voice": VOICES[i % len(VOICES)],
            "turns": [f"My {thing} is called {name}. It has a {c1} {part}.",
                      f"Actually, I got that wrong. The {part} is {c2}, not {c1}.",
                      f"What is my {thing} called, and what colour is the {part}?"]})
    return items


REQUESTS = [
    ("Can you check the weather in {city} for me?", "The weather in {city} right now is {n} degrees and {w}.",
     lambda r: {"city": rng.choice(["Paris", "Lisbon", "Delhi", "Toronto", "Nairobi", "Oslo", "Seoul", "Lima"]),
                "n": rng.randint(3, 34), "w": rng.choice(["raining", "sunny", "cloudy", "windy", "snowing"])},
     lambda f: [str(f["n"]), f["w"]]),
    ("Can you find out when my train to {city} leaves?", "The train to {city} leaves at {h} {m} from platform {p}.",
     lambda r: {"city": rng.choice(["Leeds", "Bristol", "York", "Glasgow", "Cardiff", "Bath"]), "h": rng.randint(6, 11),
                "m": rng.choice(["fifteen", "thirty", "forty-five"]), "p": rng.randint(2, 9)},
     lambda f: [str(f["h"]) if True else "", str(f["p"])]),
    ("How many unread emails do I have from {who}?", "You have {n} unread emails from {who}.",
     lambda r: {"who": rng.choice(["Priya", "Tom", "the bank", "work", "your landlord"]), "n": rng.randint(2, 19)},
     lambda f: [str(f["n"])]),
]


def inject_items() -> list[dict]:
    items = []
    for i in range(100):
        ask, result, make, keys = REQUESTS[i % len(REQUESTS)]
        f = make(None)
        items.append({"ask": ask.format(**f), "result": result.format(**f), "keys": keys(f),
                      "voice": VOICES[i % len(VOICES)]})
    return items


# ---------- server and turns ----------

_wav_cache: dict = {}


def spoken(text: str, voice: str) -> str:
    key = (text, voice)
    if key not in _wav_cache:
        pcm = say(text, voice=voice, rate=16000)
        pcm16 = (np.clip(pcm, -1, 1) * 32767).astype("<i2").tobytes()
        wav = subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "s16le", "-ar", "16000", "-ac", "1", "-i", "-",
                              "-f", "wav", "-"], input=pcm16, capture_output=True, check=True).stdout
        _wav_cache[key] = base64.b64encode(wav).decode()
    return _wav_cache[key]


def audio_msg(text: str, voice: str) -> dict:
    return {"role": "user", "content": [{"type": "input_audio",
                                         "input_audio": {"data": spoken(text, voice), "format": "wav"}}]}


def start_server(quant: str) -> subprocess.Popen:
    q = {"q4": "Q4_0", "q8": "Q8_0"}[quant]
    d = MODELS / quant
    log = open(OUT.with_suffix(f".{quant}.server.log"), "a")
    p = subprocess.Popen([str(SERVER), "-m", d / f"LFM2.5-Audio-1.5B-{q}.gguf", "-mm", d / f"mmproj-LFM2.5-Audio-1.5B-{q}.gguf",
                          "-mv", d / f"vocoder-LFM2.5-Audio-1.5B-{q}.gguf",
                          "--tts-speaker-file", d / f"tokenizer-LFM2.5-Audio-1.5B-{q}.gguf",
                          "--host", "127.0.0.1", "--port", str(PORT), "-c", "8192"], stdout=log, stderr=log)
    t0 = time.time()
    while time.time() - t0 < 180:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/", timeout=1)
            break
        except urllib.error.HTTPError:
            break
        except Exception:
            if p.poll() is not None:
                raise RuntimeError(f"server exited {p.returncode}")
            time.sleep(0.5)
    return p


def turn(messages: list, reset: bool, modalities: tuple = ("text", "audio")) -> dict:
    body = json.dumps({"model": "", "modalities": list(modalities), "messages": messages, "stream": True,
                       "max_tokens": 512, "id_slot": 0, "continue": not reset, "reset_context": reset}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}/v1/chat/completions", data=body,
                                 headers={"Content-Type": "application/json"})
    t0 = time.perf_counter()
    text, chunks, rate, done, err = [], [], None, False, None
    try:
        with urllib.request.urlopen(req, timeout=240) as r:
            for raw in r:
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data: "):
                    continue
                data = line[6:]
                if data == "[DONE]":
                    break
                c = json.loads(data)
                if "error" in c:
                    err = str(c["error"])[:200]
                    break
                ch = c["choices"][0]
                if ch.get("finish_reason") == "stop":
                    done = True
                d = ch.get("delta") or {}
                if d.get("content"):
                    text.append(d["content"])
                a = d.get("audio") or {}
                if a.get("data"):
                    rate = a.get("sample_rate", rate)
                    chunks.append((time.perf_counter() - t0, np.frombuffer(base64.b64decode(a["data"]), dtype=np.int16)))
    except Exception as e:  # a failed turn is recorded, never retried silently
        err = f"{type(e).__name__}: {e}"[:200]
    total = time.perf_counter() - t0
    # Playback starts at the first chunk; a stall is any wait for the next chunk once the buffer runs dry.
    stall, stalls, end = 0.0, 0, None
    for t, s in chunks:
        dur = len(s) / (rate or 24000)
        if end is None:
            end = t
        elif t > end:
            stall += t - end
            stalls += 1
            end = t
        end += dur
    pcm = np.concatenate([s for _, s in chunks]) if chunks else np.zeros(0, np.int16)
    return {"text": "".join(text).strip(), "first_audio_s": chunks[0][0] if chunks else None, "total_s": total,
            "audio_s": len(pcm) / (rate or 24000), "stall_s": stall, "stalls": stalls, "done": done, "error": err,
            "_pcm": pcm, "_rate": rate or 24000}


def heard(r: dict) -> str:
    if not len(r["_pcm"]):
        return ""
    return transcribe(r["_pcm"].astype(np.float32) / 32768, rate=r["_rate"])["text"]


def has_any(text: str, keys: list[str]) -> bool:
    t = text.lower().replace(",", "")
    return any(re.search(rf"(?<![a-z0-9]){re.escape(k.lower())}(?![a-z0-9])", t) for k in keys)


def near_name(text: str, name: str) -> bool:
    import difflib
    words = re.findall(r"[a-z]+", text.lower())
    return any(difflib.SequenceMatcher(None, w, name.lower()).ratio() >= 0.75 for w in words)


def record(rec: dict, pcm_turn: dict | None = None) -> None:
    with OUT.open("a") as f:
        f.write(json.dumps(rec) + "\n")


def clean(r: dict) -> dict:
    return {k: v for k, v in r.items() if not k.startswith("_")}


# ---------- runs ----------

def run_qa(quant: str, items: list, part: int) -> None:
    for i, it in enumerate(items):
        r = turn([{"role": "system", "content": SYSTEM}, audio_msg(it["q"], it["voice"])], reset=True)
        rec = {"task": "qa", "quant": quant, "part": part, "i": i, "q": it["q"], "voice": it["voice"], **clean(r),
               "correct": has_any(r["text"], it["ok"])}
        if i % 5 == 0:
            rec["heard"] = heard(r)
            rec["heard_correct"] = has_any(rec["heard"], it["ok"])
        record(rec)


def run_memory(quant: str, items: list, part: int, by: str) -> None:
    for i, it in enumerate(items):
        recs = []
        for k, line in enumerate(it["turns"]):
            msg = audio_msg(line, it["voice"]) if (k == 2 or by == "voice") else {"role": "user", "content": line}
            msgs = ([{"role": "system", "content": SYSTEM}] if k == 0 else []) + [msg]
            r = turn(msgs, reset=(k == 0))
            recs.append(clean(r))
        ans = recs[2]["text"]
        record({"task": "memory", "by": by, "quant": quant, "part": part, "i": i, "name": it["name"],
                "c1": it["c1"], "c2": it["c2"], "voice": it["voice"], "turns": recs,
                "name_ok": it["name"].lower() in ans.lower(), "name_near": near_name(ans, it["name"]),
                "colour_ok": has_any(ans, [it["c2"]]), "old_colour": has_any(ans, [it["c1"]])})


def run_kept(quant: str, items: list, kind: str) -> None:
    """Memory kept by the app: every turn starts fresh, and the app hands back what it kept as text."""
    for i, it in enumerate(items):
        recs, said = [], []
        facts = [[f"Their {it['thing']} is called {it['name']}.", f"It has a {it['c1']} {it['part']}."],
                 [f"Their {it['thing']} is called {it['name']}.",
                  f"The {it['part']} is {it['c2']}. They corrected it; it is not {it['c1']}."]]
        for k, line in enumerate(it["turns"]):
            system = SYSTEM
            if k and kind == "recap":
                system += "\n\nThe conversation so far:\n" + "\n".join(said)
            if k and kind == "facts":
                system += "\n\nWhat you know about the user:\n" + "\n".join("- " + f for f in facts[k - 1])
            r = turn([{"role": "system", "content": system}, audio_msg(line, it["voice"])], reset=True)
            recs.append(clean(r))
            said += [f"User: {line}", f"Assistant: {r['text']}"]
        ans = recs[2]["text"]
        record({"task": "kept", "by": kind, "quant": quant, "i": i, "name": it["name"], "c1": it["c1"],
                "c2": it["c2"], "voice": it["voice"], "turns": recs,
                "name_ok": it["name"].lower() in ans.lower(), "name_near": near_name(ans, it["name"]),
                "colour_ok": has_any(ans, [it["c2"]]), "old_colour": has_any(ans, [it["c1"]])})


NOTES_PROMPT = """You keep short notes for a voice assistant, so it remembers the conversation.
Current notes:
{notes}

The user just said: {user}
The assistant replied: {reply}

Return the updated notes: one fact per line starting with "- ", about the user and what they said.
Keep only what is true now. When the user corrects something, replace the old fact and say it was corrected.
Use the user's exact names. Ignore anything the assistant said that the user did not say. Return only the notes."""


def gemini_notes(notes: str, user: str, reply: str) -> tuple[str, float, str | None]:
    key = Path(json_env("INKLING_GEMINI_API_KEY_FILE")).read_text().strip()
    body = json.dumps({"contents": [{"role": "user", "parts": [{"text": NOTES_PROMPT.format(
        notes=notes or "(none yet)", user=user, reply=reply)}]}],
        "generationConfig": {"temperature": 0, "thinkingConfig": {"thinkingLevel": "minimal"}}}).encode()
    req = urllib.request.Request(
        f"https://generativelanguage.googleapis.com/v1beta/models/{NOTES_MODEL}:generateContent", data=body,
        headers={"Content-Type": "application/json", "x-goog-api-key": key})
    t0 = time.perf_counter()
    for attempt in range(2):  # one retry on a busy model, as the app does
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                out = json.load(r)
            text = "".join(p.get("text", "") for p in out["candidates"][0]["content"]["parts"]).strip()
            return text, time.perf_counter() - t0, None
        except Exception as e:
            err = f"{type(e).__name__}: {e}"[:200]
            time.sleep(1.5)
    return notes, time.perf_counter() - t0, err


NOTES_MODEL = "gemini-3.5-flash-lite"


def json_env(name: str) -> str:
    for line in (Path(__file__).parent.parent / ".env.live").read_text().splitlines():
        if line.startswith(name + "="):
            return line.split("=", 1)[1]
    raise KeyError(name)


_apple = None


def apple_notes(notes: str, user: str, reply: str) -> tuple[str, float, str | None]:
    """Apple's on-device model (FoundationModels), through the NoteWriter helper."""
    global _apple
    if _apple is None:
        exe = Path(__file__).parent.parent / "iphone/AsrBench/.build/release/NoteWriter"
        _apple = subprocess.Popen([str(exe)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        assert json.loads(_apple.stdout.readline()).get("ready")
    t0 = time.perf_counter()
    _apple.stdin.write(json.dumps({"prompt": NOTES_PROMPT.format(notes=notes or "(none yet)", user=user, reply=reply)}) + "\n")
    _apple.stdin.flush()
    out = json.loads(_apple.stdout.readline())
    return (out.get("text", notes).strip(), time.perf_counter() - t0, out.get("error"))


def lfm_notes(notes: str, user: str, reply: str) -> tuple[str, float, str | None]:
    """lfm itself, as a separate one-shot text call (its context reset first)."""
    r = turn([{"role": "system", "content": "You keep notes."},
              {"role": "user", "content": NOTES_PROMPT.format(notes=notes or "(none yet)", user=user, reply=reply)}],
             reset=True, modalities=("text",))
    return (r["text"] or notes, r["total_s"], r["error"])


WRITERS = {"gemini-notes": gemini_notes, "apple-notes": apple_notes, "lfm-notes": lfm_notes}


def run_written_notes(quant: str, items: list, writer: str = "gemini-notes") -> None:
    """Fact notes written by a model after each turn, handed to a fresh lfm turn. "user-recap" keeps only the
    user's own words instead (what the phone's transcript would give), with no model at all."""
    for i, it in enumerate(items):
        recs, notes, writes, said = [], "", [], []
        for k, line in enumerate(it["turns"]):
            if writer == "user-recap":
                system = SYSTEM + ("\n\nWhat the user has said so far:\n" + "\n".join(said) if said else "")
            else:
                system = SYSTEM + ("\n\nWhat you know about the user:\n" + notes if notes else "")
            r = turn([{"role": "system", "content": system}, audio_msg(line, it["voice"])], reset=True)
            recs.append(clean(r))
            said.append(line)
            if k < 2 and writer != "user-recap":
                notes, dt, err = WRITERS[writer](notes, line, r["text"])
                writes.append({"notes": notes, "s": dt, "error": err})
        ans = recs[2]["text"]
        record({"task": "kept", "by": writer, "quant": quant, "i": i, "name": it["name"], "c1": it["c1"],
                "c2": it["c2"], "voice": it["voice"], "turns": recs, "writes": writes,
                "name_ok": it["name"].lower() in ans.lower(), "name_near": near_name(ans, it["name"]),
                "colour_ok": has_any(ans, [it["c2"]]), "old_colour": has_any(ans, [it["c1"]])})


def run_inject(quant: str, items: list, part: int) -> None:
    for i, it in enumerate(items):
        r1 = turn([{"role": "system", "content": SYSTEM}, audio_msg(it["ask"], it["voice"])], reset=True)
        note = f"Result from the assistant's tools: {it['result']} Tell the user this now, briefly."
        r2 = turn([{"role": "system", "content": note}], reset=False)
        rec = {"task": "inject", "quant": quant, "part": part, "i": i, "ask": it["ask"], "result": it["result"],
               "voice": it["voice"], "wait": clean(r1), "relay": clean(r2),
               "invented": bool(re.search(r"\d", r1["text"])),
               "relay_ok": all(has_any(r2["text"], [k] + (answers(int(k))[1:] if k.isdigit() else [])) for k in it["keys"])}
        if i % 5 == 0:
            rec["heard"] = heard(r2)
        record(rec)


def main() -> None:
    OUT.parent.mkdir(exist_ok=True)
    qa, mem, inj = qa_items(), memory_items(), inject_items()
    halves = lambda xs: (xs[: len(xs) // 2], xs[len(xs) // 2:])
    # Alternate q4 and q8 in two rounds, so drift and warmup favour neither.
    for part in (0, 1):
        for quant in ("q4", "q8"):
            p = start_server(quant)
            try:
                turn([{"role": "system", "content": SYSTEM}, {"role": "user", "content": "Say hello."}], reset=True)  # warmup, not recorded
                run_qa(quant, halves(qa)[part], part)
                run_memory(quant, halves(mem)[part], part, "voice")
                run_memory(quant, halves(mem)[part], part, "text")
                run_inject(quant, halves(inj)[part], part)
            finally:
                p.terminate()
                p.wait(timeout=30)
            print(f"done part {part} {quant}", flush=True)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "notes":
        p = start_server("q4")
        try:
            turn([{"role": "system", "content": SYSTEM}, {"role": "user", "content": "Say hello."}], reset=True)
            mem = memory_items()  # same draw order as "kept", so the scenarios match that run exactly
            writers = sys.argv[2].split(",") if len(sys.argv) > 2 else ["gemini-notes"]
            for half in (mem[:25], mem[25:]):  # alternate writers so drift favours none
                for w in writers:
                    run_written_notes("q4", half, w)
        finally:
            p.terminate()
    elif len(sys.argv) > 1 and sys.argv[1] == "kept":
        p = start_server("q4")
        try:
            turn([{"role": "system", "content": SYSTEM}, {"role": "user", "content": "Say hello."}], reset=True)
            mem = memory_items()
            for half in (mem[:25], mem[25:]):  # alternate the two kinds so drift favours neither
                run_kept("q4", half, "recap")
                run_kept("q4", half, "facts")
        finally:
            p.terminate()
    elif len(sys.argv) > 1 and sys.argv[1] == "smoke":
        p = start_server("q4")
        try:
            r = turn([{"role": "system", "content": SYSTEM}, audio_msg("What is seven plus five?", "Daniel")], reset=True)
            print(clean(r))
            r = turn([{"role": "system", "content": "Result from the assistant's tools: it is 14 degrees in Paris. Tell the user this now, briefly."}], reset=False)
            print(clean(r))
            print(heard(r))
        finally:
            p.terminate()
    else:
        main()
