"""Thinking sounds ("uhh", "sooo") that cover the wait between a hard end of turn and the first word of the answer.

Rules:
1. Only when the answer is not ready within `grace_ms` of the hard end. A fast answer needs no filler.
2. Then only with probability `p`, so it does not become a tic.
3. Never the same filler twice in a row, and never two turns running.
4. A filler never replaces a real reply: once the answer's audio is ready, it plays after the filler ends.
"""
from dataclasses import dataclass, field
import random

FILLERS = ["uhhh", "sooo", "hmm", "umm", "okay so"]


@dataclass
class FillerPicker:
    p: float = 0.4
    grace_ms: int = 300
    rng: random.Random = field(default_factory=random.Random)
    last: str | None = None
    used_last_turn: bool = False

    def pick(self, answer_ready_ms: float | None) -> str | None:
        """answer_ready_ms: time from hard end to the answer's first audio, or None if not known yet."""
        if answer_ready_ms is not None and answer_ready_ms <= self.grace_ms:
            self.used_last_turn = False
            return None
        if self.used_last_turn or self.rng.random() >= self.p:
            self.used_last_turn = False
            return None
        choice = self.rng.choice([f for f in FILLERS if f != self.last])
        self.last, self.used_last_turn = choice, True
        return choice
