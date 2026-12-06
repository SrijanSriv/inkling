"""Does Gemini start its reply with words we chose? Three ways, same questions, same voice prompt as src/live-turns.ts.

  instruct   the Pi's way today: a note in the user turn ("start your reply with exactly those words")
  compat     true prefill through the OpenAI-compatible endpoint the Pi uses: the request ends with an assistant turn
  native     true prefill through the native generateContent API: contents end with a model turn

For each call it records the HTTP status, time to the full reply, the reply, and whether the reply fits: for instruct,
it starts with the opener; for prefill, it continues the opener instead of starting over or repeating it.

Run: ../cascade/.venv/bin/python prefill_test.py [model]   (key from INKLING_GEMINI_API_KEY_FILE in ../.env.live)
Paced at one call every 5 s: the key is shared with live Ellie, whose free tier allows 15 a minute.
"""
import json, os, re, sys, time, urllib.request, urllib.error
from pathlib import Path

HERE = Path(__file__).resolve().parent
MODEL = sys.argv[1] if __name__ == "__main__" and len(sys.argv) > 1 else "gemini-3.5-flash-lite"
OUT = HERE.parent / "results" / "opener-test" / f"prefill-{MODEL}.jsonl"

env = dict(l.split("=", 1) for l in (HERE.parent / ".env.live").read_text().splitlines() if "=" in l and not l.startswith("#"))
KEY = Path(os.path.expanduser(env["INKLING_GEMINI_API_KEY_FILE"].strip())).read_text().strip()

SYSTEM = ("You are Ellie, a friendly voice assistant in a spoken conversation, running in a phone app: "
          "the phone hears the person with on-device speech recognition and speaks your replies with an on-device voice. "
          "Speak in plain English sentences: no lists, markdown, links or emoji. Keep replies to one to three short sentences, "
          "unless the person asks for something long, such as counting, a story or a full list: then say all of it, never "
          "\"and so on\". The person's words are a speech transcript and may have misheard words; guess the likely meaning. "
          "You have no tools and cannot do things for the person; say so if asked.")

# Generic questions (no one's data), each with an opener a path-based chooser could give it.
CASES = [
    ("What's the capital of Spain?", "I'm pretty sure it's"),
    ("Who painted The Persistence of Memory?", "If I remember right,"),
    ("How far is the moon from the earth?", "Roughly speaking,"),
    ("What's the hex code for navy blue?", "I think it's"),
    ("Why is the sky blue?", "Basically,"),
    ("Should I learn Rust or Go first?", "Honestly, it depends, but"),
    ("Can you recommend a good sci-fi book?", "One I'd go for is"),
    ("What's a good way to fall asleep faster?", "A simple one is"),
    ("When did Napoleon die?", "If I remember right,"),
    ("I just got back from a really long run.", "Oh nice,"),
    ("What's the tallest mountain in Africa?", "That would be"),
    ("Is it okay to drink coffee late at night?", "It can be, but"),
]

def instruct_text(q, opener):  # the exact note src/live-turns.ts spoken() adds
    return (f'(You already began your spoken reply out loud with: "{opener}". Start your reply with exactly those words and carry on '
            "from them, so the whole reply reads as one natural sentence that fits what they said; never contradict them. "
            f"The words already said are cut off before your reply is spoken.) {q}")

def post(url, body, headers):
    req = urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json", **headers})
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read()), (time.time() - t) * 1000
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode()[:400]}, (time.time() - t) * 1000

def compat(messages):
    s, j, ms = post("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
                    {"model": MODEL, "messages": [{"role": "system", "content": SYSTEM}, *messages], "reasoning_effort": "minimal", "max_tokens": 400},
                    {"Authorization": f"Bearer {KEY}"})
    text = j["choices"][0]["message"].get("content") or "" if s == 200 else ""
    return s, text, ms, j.get("error")

def native(contents):
    s, j, ms = post(f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent",
                    {"systemInstruction": {"parts": [{"text": SYSTEM}]}, "contents": contents,
                     "generationConfig": {"maxOutputTokens": 400, "thinkingConfig": {"thinkingLevel": "minimal"}}},
                    {"x-goog-api-key": KEY})
    text = "".join(p.get("text", "") for p in j["candidates"][0]["content"].get("parts", [])) if s == 200 and j.get("candidates") else ""
    return s, text, ms, j.get("error")

words = lambda s: re.findall(r"[a-z']+", s.lower())

def starts_with(reply, opener):
    w, o = words(reply), words(opener)
    return w[:len(o)] == o

def continues(reply, opener):
    """A prefill continuation fits when it does not restart: it neither repeats the opener nor opens a fresh sentence."""
    r = reply.lstrip()
    if not r: return False
    if starts_with(r, opener): return False
    return not re.match(r"[A-Z]", r) or r.split()[0] in ("I", "I'm", "I'd", "Madrid", "Mount", "Kilimanjaro", "Salvador", "Dalí")

METHODS = {
    "instruct": lambda q, o: compat([{"role": "user", "content": instruct_text(q, o)}]),
    "compat": lambda q, o: compat([{"role": "user", "content": q}, {"role": "assistant", "content": o}]),
    "native": lambda q, o: native([{"role": "user", "parts": [{"text": q}]}, {"role": "model", "parts": [{"text": o}]}]),
}

if __name__ == "__main__":
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with OUT.open("w") as f:
        for q, o in CASES:
            for m, call in METHODS.items():
                s, text, ms, err = call(q, o)
                ok = s == 200 and (starts_with(text, o) if m == "instruct" else continues(text, o))
                row = {"method": m, "q": q, "opener": o, "status": s, "ms": round(ms), "fits": ok, "reply": text, **({"error": err} if err else {})}
                f.write(json.dumps(row) + "\n"); f.flush()
                print(f"{m:8} {s} {ms:5.0f}ms {'fits' if ok else 'NO  '} | {o} || {text.strip()[:110]!r}" + (f"  ERR {str(err)[:120]}" if err else ""))
                time.sleep(5)
    print("saved", OUT)
