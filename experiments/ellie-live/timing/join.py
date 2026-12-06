"""Per-stage timing of Ellie Live turns, phone and Pi joined by requestId.

  python3 join.py <diag.log> <live-timing.jsonl>

Each device times its own stages (no shared clock is needed): the phone from the end of speech and from sending the
request, the Pi from the request's arrival. The network and buffering between them is what is left over:
phone(first words after asking) - pi(first text sent). Gaps, in the order a turn goes through them:
  endpoint    end of speech -> turn ended (Smart Turn or the 1.6 s ceiling)
  pi_queue    request arrived -> model work started
  model_first model work started -> first text from the model (Ellie mode, streamed turns)
  first_text  first model text -> first clause or sentence sent to the phone
  network     first text sent by the Pi -> first words on the phone (both directions plus buffering)
  voice       Kokoro making the first piece
  rest        what is left of end of speech -> answer audio (playback start, waiting behind a hum)
Times only, never words."""
import json, re, sys
from statistics import median


def q(xs):
    xs = sorted(x for x in xs if x is not None)
    return f"n={len(xs):3} p50={xs[len(xs) // 2]:5} p90={xs[min(len(xs) - 1, int(len(xs) * .9))]:5}" if xs else "n=  0"


def main(diag, pijson):
    pi = {}
    for l in open(pijson):
        try:
            r = json.loads(l)
            pi[r["requestId"]] = r
        except ValueError:
            pass
    turns, end = {}, None
    for l in open(diag):
        if m := re.search(r"hard end \((.*?)\); end of speech (\d+) ms ago", l):
            end = ("ceiling" if "ceiling" in m[1] else "smart" if "smart" in m[1] else "other", int(m[2]))
        elif m := re.search(r"asking (\S+)", l):
            turns[m[1]] = {"why": end[0] if end else "?", "endpoint": end[1] if end else None}
            end = None
        elif m := re.search(r"first words (\S+) after (\d+) ms", l):
            turns.get(m[1], {}).setdefault("fw", int(m[2]))
        elif m := re.search(r"reply (\S+) after (\d+) ms", l):
            turns.get(m[1], {})["reply"] = int(m[2])
        elif m := re.search(r"voice: first piece (\S+) made in (\d+) ms", l):
            turns.get(m[1], {}).setdefault("voice", int(m[2]))
        elif m := re.search(r"answer audio (\S+) (\d+) ms after the end of speech", l):
            turns.get(m[1], {})["audio"] = int(m[2])
    rows = []
    for rid, t in turns.items():
        p = pi.get(rid, {})
        if "audio" not in t:
            continue
        r = dict(t, id=rid, pi_queue=p.get("queuedMs"), pi_total=p.get("totalMs"))
        if p.get("firstTokenMs") is not None:
            r["model_first"] = p["firstTokenMs"] - (p.get("queuedMs") or 0)
        if p.get("firstTextMs") is not None and p.get("firstTokenMs") is not None:
            r["first_text"] = p["firstTextMs"] - p["firstTokenMs"]
        if p.get("firstTextMs") is not None and "fw" in t:
            r["network"] = t["fw"] - p["firstTextMs"]
        elif p.get("totalMs") is not None and "reply" in t:
            r["network"] = t["reply"] - p["totalMs"]
        known = [r.get(k) for k in ("endpoint",)] + [t.get("fw", t.get("reply")), t.get("voice")]
        if all(k is not None for k in known):
            r["rest"] = t["audio"] - sum(known)
        rows.append(r)
    print(f"{len(rows)} turns ({sum(r['why'] == 'ceiling' for r in rows)} ended at the silence ceiling)")
    for k in ("endpoint", "pi_queue", "model_first", "first_text", "network", "voice", "rest", "audio"):
        print(f"  {k:12} {q([r.get(k) for r in rows])}")
    for why in ("smart", "ceiling"):
        print(f"  audio, {why:7} {q([r['audio'] for r in rows if r['why'] == why])}")


if __name__ == "__main__":
    main(*sys.argv[1:3])
