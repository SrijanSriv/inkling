"""Builds the blind listening test from make_stimuli.py's clips, and serves it.

Two parts, each in random order, sides random:
  1. turn trials: one question and two of Ellie's replies to it. Every A-C and B-C pair where the clips differ, and 20 of
     the A-B pairs. Plus decoys (the same clip on both sides, about 10%) and swapped repeats (an earlier trial again,
     sides swapped, about 15%) to check the listener's consistency.
  2. session trials: a whole 6-turn conversation in two conditions. 4 per comparison (A-B, A-C, B-C).
The listener picks the more natural one, or "neither / same". Answers save to answers.json after every pick, so the
test can stop and resume.

  PYTHONPATH=../cascade ../cascade/.venv/bin/python build_test.py build
  python3 build_test.py serve      then open http://localhost:8765
"""
import json, random, sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / "results" / "opener-test" / "stimuli"
CLIPS = OUT / "clips"
SR = 24_000

def build():
    import numpy as np, soundfile as sf
    rows = json.loads((OUT / "texts.json").read_text())
    rng = random.Random(2026)
    (OUT / "full").mkdir(exist_ok=True)
    read = lambda n: sf.read(CLIPS / n, dtype="float32")[0]
    gap = lambda s: np.zeros(int(s * SR), np.float32)
    clip = lambda r, c: f"s{r['session']}t{r['turn']}-{c if c == 'A' or r[c]['opener'] else 'A'}"

    def turn_file(r, c):
        name = clip(r, c)
        f = OUT / "full" / f"{name}.wav"
        if not f.exists(): sf.write(f, np.concatenate([read(f"s{r['session']}t{r['turn']}-q.wav"), gap(0.6), read(f"{name}.wav")]), SR)
        return f"full/{name}.wav"

    um = len(np.fromfile(HERE.parent / "iphone" / "Voice" / "um-rise.f32", dtype=np.float32)) + int(0.25 * SR)
    # Whole conversations leave out the uhm (and the 0.25 s after it), as the phone does by default from 2026-12-06.
    # Every clip was levelled as a whole, so cutting by length keeps the rest at the same loudness.
    def session_file(si, c):
        f = OUT / "full" / f"session{si}-{c}-noum.wav"
        if not f.exists():
            parts = []
            for r in (r for r in rows if r["session"] == si):
                parts += [read(f"s{si}t{r['turn']}-q.wav"), gap(0.6), read(f"{clip(r, c)}.wav")[um:], gap(0.9)]
            sf.write(f, np.concatenate(parts), SR)
        return f"full/session{si}-{c}-noum.wav"

    def trial(kind, a, b, fa, fb, **extra):
        left = rng.random() < 0.5
        return {"kind": kind, "conds": [a, b] if left else [b, a], "files": [fa, fb] if left else [fb, fa], **extra}

    turns = []
    ab = []
    for r in rows:
        for a, b in (("A", "B"), ("A", "C"), ("B", "C")):
            # B against C only where C says an opener; elsewhere C is A, and that pair is already A against B.
            if clip(r, a) == clip(r, b) or (b == "C" and not r["C"]["opener"]): continue
            t = trial("turn", a, b, turn_file(r, a), turn_file(r, b), q=r["q"], turn=clip(r, "A")[:-2])
            (ab if (a, b) == ("A", "B") else turns).append(t)
    turns += rng.sample(ab, min(20, len(ab)))
    n = len(turns)
    decoys = []
    for r in rng.sample(rows, max(1, round(n * 0.1))):
        c = rng.choice([c for c in "ABC" if c == "A" or r[c]["opener"]])
        f = turn_file(r, c)
        decoys.append({"kind": "turn", "conds": [c, c], "files": [f, f], "q": r["q"], "decoy": True})
    repeats = [{**t, "conds": t["conds"][::-1], "files": t["files"][::-1], "repeat": True} for t in rng.sample(turns, round(n * 0.15))]
    part1 = turns + decoys + repeats
    rng.shuffle(part1)
    # Repeats should not sit next to their originals.
    for _ in range(50):
        bad = [i for i in range(1, len(part1)) if part1[i]["files"] == part1[i - 1]["files"][::-1]]
        if not bad: break
        i = bad[0]; j = rng.randrange(len(part1)); part1[i], part1[j] = part1[j], part1[i]

    part2 = []
    sessions = sorted({r["session"] for r in rows})
    for a, b in (("A", "B"), ("A", "C"), ("B", "C")):
        for si in rng.sample(sessions, 4):
            part2.append(trial("session", a, b, session_file(si, a), session_file(si, b), session=si))
    rng.shuffle(part2)
    trials = [{**t, "id": i, "part": 1} for i, t in enumerate(part1)] + [{**t, "id": len(part1) + i, "part": 2} for i, t in enumerate(part2)]
    (OUT / "trials.json").write_text(json.dumps(trials, indent=1))
    (OUT / "index.html").write_text(PAGE)
    print(f"{len(part1)} turn trials ({len(turns)} real, {len(decoys)} decoys, {len(repeats)} repeats), {len(part2)} session trials")

PAGE = """<!doctype html><meta charset=utf-8><title>Which sounds more natural?</title>
<meta name=viewport content="width=device-width,initial-scale=1">
<style>
body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 20px;color:#222;background:#fafafa}
h1{font-size:20px;margin:0 0 4px}.muted{color:#777;font-size:14px}
.row{display:flex;gap:12px;margin:18px 0}.row>*{flex:1}
button{font:inherit;padding:14px;border:1px solid #ccc;border-radius:10px;background:#fff;cursor:pointer}
button.play{background:#eef3ff;border-color:#b8c8ee}button.playing{background:#d6e2ff}
button:disabled{opacity:.4;cursor:default}button.pick:hover:not(:disabled){border-color:#333}
.bar{height:4px;background:#e4e4e4;border-radius:2px;margin:16px 0}.bar>div{height:100%;background:#4a6fd6;border-radius:2px}
</style>
<h1>Which sounds more natural?</h1>
<div class=muted>Listen to both, then pick the one that sounds more like a real person talking. Judge how Ellie starts and
how she talks, not whether the facts are right. Pick &ldquo;about the same&rdquo; when you cannot tell. Keys: 1 and 2 play,
A, B or N picks.</div>
<div class=bar><div id=bar></div></div>
<div id=status class=muted></div>
<div class=row><button class=play id=p0>&#9654; Play A</button><button class=play id=p1>&#9654; Play B</button></div>
<div class=row><button class=pick id=k0 disabled>A is more natural</button><button class=pick id=kn disabled>About the same</button><button class=pick id=k1 disabled>B is more natural</button></div>
<div id=note class=muted></div>
<script>
let trials=[],done={},i=0,heard=[0,0];const audio=new Audio();let playing=-1;
const $=id=>document.getElementById(id);
async function start(){trials=await (await fetch('trials.json')).json();done=await (await fetch('answers.json').then(r=>r.ok?r:{json:()=>({})})).json();next()}
function next(){i=trials.findIndex(t=>!(t.id in done));heard=[0,0];stop();
 const n=Object.keys(done).length;$('bar').style.width=(100*n/trials.length)+'%';
 if(i<0){$('status').textContent='All done, thank you. You can close this page.';for(const b of document.querySelectorAll('button'))b.disabled=true;return}
 const t=trials[i];$('status').textContent=`${n+1} of ${trials.length}`+(t.kind=='session'?' \\u00b7 part 2: whole conversations (about a minute each)':' \\u00b7 part 1: single replies');
 $('note').textContent='';enable()}
function enable(){const ok=heard[0]&&heard[1];for(const k of['k0','kn','k1'])$(k).disabled=!ok}
function stop(){audio.pause();playing=-1;$('p0').classList.remove('playing');$('p1').classList.remove('playing')}
audio.onerror=()=>{stop();$('note').textContent='That clip did not load. Reload the page (your answers are kept).'};
function play(s){if(i<0)return;if(playing==s){stop();return}stop();audio.src=trials[i].files[s];audio.play().catch(e=>{$('note').textContent='Could not play: '+e.message+'. Reload the page (your answers are kept).'});playing=s;$('p'+s).classList.add('playing');
 audio.onended=()=>{heard[s]=1;stop();enable()}}
async function pick(c){if(i<0||!(heard[0]&&heard[1]))return;const t=trials[i];
 done[t.id]={pick:c,winner:c=='n'?null:t.conds[+c],at:new Date().toISOString()};
 await fetch('save',{method:'POST',body:JSON.stringify(done)});next()}
$('p0').onclick=()=>play(0);$('p1').onclick=()=>play(1);$('k0').onclick=()=>pick('0');$('k1').onclick=()=>pick('1');$('kn').onclick=()=>pick('n');
onkeydown=e=>{const k=e.key.toLowerCase();if(k=='1')play(0);if(k=='2')play(1);if(k=='a')pick('0');if(k=='b')pick('1');if(k=='n')pick('n')};
start();
</script>"""

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=str(OUT), **k)
    def do_POST(self):
        if self.path != "/save": self.send_error(404); return
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        (OUT / "answers.json").write_text(json.dumps(data, indent=1))
        self.send_response(204); self.end_headers()
    def log_message(self, *a): pass
    def do_GET(self):
        # Safari plays audio only from a server that answers byte ranges; http.server does not.
        rng = self.headers.get("Range")
        f = OUT / self.path.lstrip("/").split("?")[0]
        if not rng or not rng.startswith("bytes=") or not f.is_file() or ".." in self.path: return super().do_GET()
        size = f.stat().st_size
        a, _, b = rng[6:].split(",")[0].partition("-")
        start, end = (size - int(b), size - 1) if not a else (int(a), min(int(b) if b else size - 1, size - 1))
        if start >= size: self.send_error(416); return
        self.send_response(206)
        self.send_header("Content-Type", self.guess_type(str(f)))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        with f.open("rb") as h:
            h.seek(start); self.wfile.write(h.read(end - start + 1))

if __name__ == "__main__":
    if sys.argv[1] == "build": build()
    else:
        print("http://localhost:8765"); ThreadingHTTPServer(("127.0.0.1", 8765), Handler).serve_forever()
