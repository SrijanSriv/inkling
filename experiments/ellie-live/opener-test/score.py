"""Scores the listening test: python3 score.py

For each comparison (A-B, A-C, B-C) and each part: wins, "about the same", and an exact two-sided binomial test on the
decided picks. Then Bradley-Terry strengths over all real trials (decoys and repeats left out), and two checks on the
listener: decoys answered "about the same", and swapped repeats that got the same answer.
"""
import json
from math import comb
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "results" / "opener-test" / "stimuli"
trials = {t["id"]: t for t in json.loads((OUT / "trials.json").read_text())}
answers = {int(k): v for k, v in json.loads((OUT / "answers.json").read_text()).items()}

def binom(k, n):
    """Exact two-sided p for k of n at 0.5."""
    if n == 0: return 1.0
    p = [comb(n, i) / 2 ** n for i in range(n + 1)]
    return min(1.0, sum(x for x in p if x <= p[k] + 1e-12))

real = [(trials[i], a) for i, a in answers.items() if not trials[i].get("decoy") and not trials[i].get("repeat")]
print(f"{len(answers)} of {len(trials)} answered\n")
tests = []
for part, label in ((1, "single replies"), (2, "whole conversations")):
    print(f"part {part}, {label}")
    for pair in (("A", "B"), ("A", "C"), ("B", "C")):
        rows = [a for t, a in real if t["part"] == part and sorted(t["conds"]) == list(pair)]
        w = {c: sum(a["winner"] == c for a in rows) for c in pair}
        same = sum(a["winner"] is None for a in rows)
        n = w[pair[0]] + w[pair[1]]
        if rows: tests.append((f"part {part} {pair[0]} vs {pair[1]}", binom(w[pair[0]], n)))
        print(f"  {pair[0]} vs {pair[1]}: {w[pair[0]]} to {w[pair[1]]}, {same} the same, n={len(rows)}, p={tests[-1][1]:.3f}")

# Up to six tests at once: random answers alone give one p under 0.05 about a quarter of the time. Holm keeps that at
# 5%, over the comparisons that have answers.
held, worst = sorted(tests, key=lambda x: x[1]), 0.0
print(f"\nafter Holm's correction for {len(held)} tests:")
for k, (name, pv) in enumerate(held):
    worst = max(worst, min(1.0, pv * (len(held) - k)))
    print(f"  {name}: p={worst:.3f}{'  <- a real difference' if worst < 0.05 else ''}")

# Bradley-Terry by the MM algorithm; a tie counts half a win each way.
wins = {c: {d: 0.0 for d in "ABC"} for c in "ABC"}
for t, a in real:
    x, y = t["conds"]
    if a["winner"] is None: wins[x][y] += 0.5; wins[y][x] += 0.5
    else: wins[a["winner"]][y if a["winner"] == x else x] += 1
s = {c: 1.0 for c in "ABC"}
for _ in range(500):
    for c in "ABC":
        W = sum(wins[c].values()); den = sum((wins[c][d] + wins[d][c]) / (s[c] + s[d]) for d in "ABC" if d != c)
        if den: s[c] = max(W, 1e-9) / den
    g = sum(s.values()); s = {c: 3 * v / g for c, v in s.items()}
print("\nBradley-Terry strength (share of a win against an equal):", ", ".join(f"{c} {v / (1 + v):.2f}" for c, v in s.items()))

dec = [a for i, a in answers.items() if trials[i].get("decoy")]
print(f"decoys answered 'about the same': {sum(a['winner'] is None for a in dec)} of {len(dec)}")
same = total = 0
for i, a in answers.items():
    t = trials[i]
    if not t.get("repeat"): continue
    orig = next((j for j, u in trials.items() if not u.get("repeat") and u["files"] == t["files"][::-1]), None)
    if orig in answers: total += 1; same += answers[orig]["winner"] == a["winner"]
print(f"swapped repeats with the same answer: {same} of {total}")
