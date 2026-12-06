import json
import subprocess
from pathlib import Path

from facts import fact, score, spoken_digits

RUNTIME = Path(__file__).resolve().parent.parent / "runtime"


def test_matches_typescript_backend():
    js = ("import {deterministicFact as f} from './deterministic-backend.ts';"
          "console.log(JSON.stringify([f('s1','what is the locker code',1), f('s2','x',3)]))")
    out = subprocess.run(["npx", "tsx", "-e", js], cwd=RUNTIME, capture_output=True, text=True, check=True).stdout
    assert json.loads(out) == [fact("s1", "what is the locker code", 1), fact("s2", "x", 3)]


def test_digits_from_words_and_numerals():
    assert spoken_digits("Gate four eight, 1 seven.") == "4817"
    assert spoken_digits("I'll wait for you, too.") == ""


def test_score_needs_every_part():
    f = {"name": "Priya", "place": "gate", "digits": "4817"}
    assert score("Priya is waiting at gate 4817.", f)["exact"]
    assert not score("Priya is waiting at gate 4871.", f)["exact"]
