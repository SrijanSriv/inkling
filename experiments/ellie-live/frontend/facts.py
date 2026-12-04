"""Python twin of runtime/deterministic-backend.ts deterministicFact (checked against it in test_facts.py)."""
import hashlib
import re

NAMES = ["Priya", "Marcus", "Elena", "Tobias", "Nadia", "Oliver", "Farah", "Daniel"]
PLACES = ["platform", "locker", "gate", "room", "bay", "counter"]
DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]


def fact(seed: str, objective: str, revision: int) -> dict:
    h = hashlib.sha256(f"{seed}\0{objective}\0{revision}".encode()).digest()
    name, place = NAMES[h[0] % len(NAMES)], PLACES[h[1] % len(PLACES)]
    digits = "".join(str(b % 10) for b in h[2:6])
    spoken = " ".join(DIGITS[int(d)] for d in digits)
    return {"text": f"{name} is waiting at {place} {spoken}.", "name": name, "place": place, "digits": digits}


_WORD = {w: str(i) for i, w in enumerate(DIGITS)} | {"oh": "0", "for": "4", "to": "2", "too": "2", "won": "1"}


def spoken_digits(text: str) -> str:
    """All digits mentioned in a transcript, in order, whether written as numerals or words."""
    out = []
    for tok in re.findall(r"[a-z]+|\d", text.lower()):
        if tok.isdigit():
            out.append(tok)
        elif tok in _WORD and tok not in ("for", "to", "too", "won"):
            out.append(_WORD[tok])
    return "".join(out)


def score(transcript: str, f: dict) -> dict:
    t = transcript.lower()
    digits = spoken_digits(t)
    return {"name": f["name"].lower() in t, "place": f["place"] in t, "digits": f["digits"] in digits,
            "exact": f["name"].lower() in t and f["place"] in t and f["digits"] in digits}
