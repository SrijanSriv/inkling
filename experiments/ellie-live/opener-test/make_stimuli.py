"""The listening test's sound clips: the same conversations (sessions.py) answered three ways.

  A  no opener: Gemini's reply as it is
  B  the old bank (git 7107b8b Openers.swift): a thinking sound and a frame on every turn with a kind, random,
     no frame again within 8 turns
  C  sparse and chosen by what the answer rests on: only facts and opinions (answered from memory here, since the
     test has no tools), at most one turn in three, about 4 words, never twice in a session, no "well", "oh", "yes", "no"

Every condition starts each reply with the phone's "uhm" (Voice/um-rise.f32), so only the words differ.
A is generated first; B and C reuse A's history and A's reply on turns without an opener, and ask Gemini for a reply
that starts with the opener (the instruction src/live-turns.ts sends; true prefill is refused, see prefill_test.py).

  ../cascade/.venv/bin/python make_stimuli.py gen     texts.json (Gemini, paced: one call every 5 s)
  PYTHONPATH=../cascade ../cascade/.venv/bin/python make_stimuli.py synth   clips (Kokoro af_heart, the person in am_michael)
"""
import json, random, re, sys, time
from pathlib import Path
from sessions import SESSIONS
from kinds import kind

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / "results" / "opener-test" / "stimuli"
TEXTS = OUT / "texts.json"
SR = 24_000

# --- the old bank, as it was in 7107b8b ---
STARTS = {
    "fact": ["Hmm,", "Hmm, okay,", "Oh, okay,", "Hmm, let me think,", "Um, let me think,", "Okay, so,"],
    "yesNo": ["Hmm,", "Hmm, well,", "Oh,", "Um, well,", "Hmm, let me think,", "Well,"],
    "opinion": ["Hmm,", "Oh, that's a good one,", "Hmm, okay,", "Well,", "Oh, okay,", "Hmm, that's a good question,"],
    "sharing": ["Oh,", "Ah,", "Oh, okay,", "Hmm,", "Ah, okay,", "Okay, so,"],
}
FRAMES = {
    "fact": ["If I remember right,", "Funnily enough,", "The way I understand it,", "So last I checked,",
             "I actually read about this once,", "From what I've read,", "So the thing is,", "I think it's roughly that",
             "The quick version is", "This one's kind of neat,", "As far as I know,", "So basically,",
             "Off the top of my head,", "If I've got this right,", "the short answer is"],
    "yesNo": ["I want to say", "I'm fairly sure", "My gut says", "Honestly, I'd say", "Last I heard,",
              "If I had to bet, I'd say", "I believe", "I'd lean towards saying", "Off the top of my head,",
              "As far as I can tell,", "I'm pretty sure", "From what I remember,"],
    "opinion": ["Honestly, what I think is", "If it were me,", "My gut says", "I'd lean towards", "The way I see it,",
                "I keep coming back to the idea that", "If you're asking me,", "I think what I'd do is",
                "Honestly, I'd probably say", "My two cents,", "I'd go with", "Personally, I think",
                "if I were in your shoes,", "Thinking about it,"],
    "sharing": ["So I'm guessing", "I hear you, and", "Honestly, I think", "So yeah,", "I feel like",
                "That's kind of", "what I'm hearing is", "I was just thinking", "You know, I think",
                "Fair enough, and", "so you're saying", "that sounds like", "so I guess", "right, so"],
}

def old_pick(k, recent, rng):
    """Openers.pick from 7107b8b."""
    fresh = [f for f in FRAMES[k] if f not in recent]
    frame = rng.choice(fresh or FRAMES[k])
    recent.append(frame)
    if len(recent) > 8: recent.pop(0)
    ws = lambda s: set(re.findall(r"[a-z']+", s.lower()))
    fits = [s for s in STARTS[k] if not ws(s) & ws(frame)]
    n = lambda s: len(s.split())
    long = [s for s in fits if n(s) + n(frame) >= 6]
    start = rng.choice(long) if long else (max(fits, key=n) if fits else "Hmm,")
    joined = frame if frame.startswith(("I ", "I'")) else frame[0].lower() + frame[1:]
    return start + " " + joined

# --- the sparse, path-chosen rule ---
SPARSE = {
    "fact": ["If I remember right,", "As far as I know,", "Off the top of my head,", "From what I've read,", "Last I checked,"],
    "opinion": ["I'd probably say", "If it were me,", "Honestly, I'd say"],
}

def sparse_pick(k, i, last, used, rng):
    if k not in SPARSE or (last is not None and i - last < 3): return None
    fresh = [f for f in SPARSE[k] if f not in used]
    if not fresh: return None
    f = rng.choice(fresh); used.add(f)
    return f

# --- Gemini, the way the Pi asks it ---
def gen():
    import prefill_test as g   # its key, prompt and request helpers (importing it does not run the test)
    rng_b, rng_c, recent = random.Random(7), random.Random(11), []
    out = json.loads(TEXTS.read_text()) if TEXTS.exists() else []   # resumes after a stop
    for si, turns in enumerate(SESSIONS):
        hist, last, used = [], None, set()
        for i, q in enumerate(turns):
            k = kind(q)
            done = next((r for r in out if r["session"] == si and r["turn"] == i), None)
            if done:   # replay the pickers so the rest of the run picks as it would have
                if k: old_pick(k, recent, rng_b)
                if sparse_pick(k, i, last, used, rng_c): last = i
                hist += [{"role": "user", "content": q}, {"role": "assistant", "content": done["A"]["text"]}]
                continue
            row = {"session": si, "turn": i, "q": q, "kind": k}
            for cond, opener in (("A", None), ("B", old_pick(k, recent, rng_b) if k else None), ("C", sparse_pick(k, i, last, used, rng_c))):
                if cond == "C" and opener: last = i
                if cond != "A" and not opener:
                    row[cond] = {"opener": None, "text": row["A"]["text"]}; continue
                for attempt in range(3):
                    msgs = [*hist, {"role": "user", "content": g.instruct_text(q, opener) if opener else q}]
                    s, text, ms, err = g.compat(msgs)
                    time.sleep(5)
                    if s == 200 and text.strip() and (not opener or g.starts_with(text, opener)): break
                    print(f"  retry {cond} {s} {str(err)[:300]}", flush=True); time.sleep(30)
                else:
                    raise SystemExit(f"no usable reply for {si}.{i} {cond}: {s} {str(err)[:300]}")
                row[cond] = {"opener": opener, "text": text.strip(), "fits": bool(opener) and g.starts_with(text, opener)}
                print(f"{si}.{i} {cond} {k or '-':8} {text.strip()[:100]!r}", flush=True)
            hist += [{"role": "user", "content": q}, {"role": "assistant", "content": row["A"]["text"]}]
            out.append(row)
            TEXTS.write_text(json.dumps(out, indent=1))

# --- Kokoro ---
def synth():
    import numpy as np, soundfile as sf
    import espeak_fix  # noqa: F401
    from kokoro import KPipeline
    pipe = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M")
    um = np.fromfile(HERE.parent / "iphone" / "Voice" / "um-rise.f32", dtype=np.float32)
    def say(text, voice, speed):
        # Sentence by sentence, as the phone speaks a streamed reply.
        parts = [s for s in re.split(r"(?<=[.!?])\s+", text.strip()) if s]
        return np.concatenate([np.concatenate([r.audio.numpy() for r in pipe(p, voice=voice, speed=speed, split_pattern=None)]) for p in parts])
    def level(x, rms=0.06):
        return np.clip(x * rms / max(np.sqrt((x ** 2).mean()), 1e-6), -1, 1).astype(np.float32)
    gap = lambda s: np.zeros(int(s * SR), np.float32)
    rows = json.loads(TEXTS.read_text())
    (OUT / "clips").mkdir(parents=True, exist_ok=True)
    for r in rows:
        name = f"s{r['session']}t{r['turn']}"
        person = level(say(r["q"], "am_michael", 1.0))
        sf.write(OUT / "clips" / f"{name}-q.wav", person, SR)
        for cond in "ABC":
            if cond != "A" and not r[cond]["opener"]: continue   # the same clip as A
            ellie = level(np.concatenate([um, gap(0.25), say(r[cond]["text"], "af_heart", 1.05)]))
            sf.write(OUT / "clips" / f"{name}-{cond}.wav", ellie, SR)
        print(name)

if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    {"gen": gen, "synth": synth}[sys.argv[1]]()
