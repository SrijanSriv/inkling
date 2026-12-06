"""Turn policy v2: a soft end that starts reversible work, a hard end that commits to speaking.

Inputs per 32 ms frame: speech or not (Silero), and, when asked, Smart Turn's probability and the streaming
transcript so far. The policy is a pure state machine (no models inside), so the same rules can be ported to the
iPhone and tested without audio.

  speaking --silence--> paused --smart turn >= soft--> soft_end --smart turn >= hard, no hanging word--> hard_end
                          |                               |
                          +--silence ceiling--------------+--------------------------------------------> hard_end
  any state before hard_end --speech--> speaking (soft-end work is cancelled)

Why two stages: Smart Turn cuts off 8-14% of English pauses and 40-51% of Hindi mid-sentence fillers at one check
(results/turn-real-2026-12-04.json). Work started at a soft end costs nothing if the person keeps talking; speaking
over them does. So only speaking waits for the stronger evidence.
"""
from dataclasses import dataclass
from enum import Enum
import re

# Words that leave a sentence open when they are the last thing said. English and common Hindi/Hinglish markers.
HANGING = {
    "um", "umm", "uh", "uhh", "er", "erm", "hm", "hmm", "so", "and", "but", "or", "because", "like", "the", "a", "an", "to",
    "for", "of", "with", "in", "on", "at", "my", "your", "if", "that", "which", "who", "is", "was", "are", "i",
    "about", "from", "into", "than", "me", "you",
    "matlab", "toh", "to", "aur", "ki", "ke", "ka", "ko", "jo", "par", "lekin", "kyunki", "yaani", "haan", "woh",
}


# Complete endings whose last word is otherwise a hanging word ("you", "me").
CLOSED = {"thank you", "thanks", "excuse me", "see you", "love you", "help me", "tell me", "with you", "for you", "to me"}


# Hanging words that also end many finished questions ("how about you", "an example of that", "what can I think of").
# A very confident Smart Turn ends the turn on these after a little more silence; on the others it never does.
WEAK = {"you", "me", "that", "of", "is", "was", "are"}


STOP = {"no", "nope", "stop", "wait", "hold on", "hang on", "one sec", "one second", "shut up", "ruko", "bas"}


def starts_with_stop(transcript: str) -> bool:
    """A barge-in that starts with a stop word ends Ellie's speech at once, even if she just said the word."""
    w = re.findall(r"[a-z']+", transcript.lower())
    return bool(w) and (w[0] in STOP or (len(w) > 1 and f"{w[0]} {w[1]}" in STOP))


def weakly_hanging(transcript: str | None) -> bool:
    words = re.findall(r"[a-z']+", (transcript or "").lower())
    return bool(words) and words[-1] in WEAK


def hanging(transcript: str | None) -> bool:
    """None: no transcript vote. An empty transcript after speech means the recognizer has not caught up (on the
    phone it decoded "Hmm," as nothing or "hm"), so the sentence counts as open."""
    if transcript is None:
        return False
    words = re.findall(r"[a-z']+", transcript.lower())
    if " ".join(words[-2:]) in CLOSED or words[-1:] == ["thanks"]:
        return False
    return not words or words[-1] in HANGING


class Phase(Enum):
    LISTENING = "listening"
    PAUSED = "paused"
    SOFT_END = "soft_end"
    HARD_END = "hard_end"


@dataclass
class Rules:
    check_after_ms: int = 200
    recheck_every_ms: int = 160
    soft_prob: float = 0.5
    hard_prob: float = 0.85
    hard_min_silence_ms: int = 400  # never commit to speaking before this much silence
    weak_prob: float = 0.9  # a weak hanging word ("you", "that", "of") ends the turn only this sure,
    weak_min_silence_ms: int = 600  # and after this much silence
    ceiling_ms: int = 1600
    # Background voices keep the voice detector on. When the person's words stop changing for this long, the turn
    # ends anyway; an unchanged sentence that ends on a hanging word waits longer (the silence ceiling on top).
    stale_ms: int = 1500
    # The silence ceiling shrinks for a finished-looking sentence as Smart Turn grows surer: ceiling_ms minus this many
    # ms times the best score of the pause, never below ceiling_floor_ms. Hanging words keep ceiling_ms.
    ceiling_slope_ms: int = 700
    ceiling_floor_ms: int = 900


class PauseHistory:
    """How long this person pauses mid-turn and then carries on (pauses of 300 ms or more, the last 50)."""

    def __init__(self):
        self.pauses: list[int] = []

    def resumed(self, ms: int) -> None:
        if ms >= 300:
            self.pauses = (self.pauses + [ms])[-50:]

    def floor(self, rules: "Rules") -> int:
        """The rules' floor, or the 90th-percentile pause plus 200 ms once there are 8 pauses, when that is longer."""
        if len(self.pauses) < 8:
            return rules.ceiling_floor_ms
        s = sorted(self.pauses)
        return max(rules.ceiling_floor_ms, s[min(len(s) - 1, len(s) * 9 // 10)] + 200)


@dataclass
class Event:
    phase: Phase
    silence_ms: int
    reason: str


class TurnPolicy:
    def __init__(self, rules: Rules | None = None, floor_ms: int | None = None):
        self.rules = rules or Rules()
        self.floor_ms = self.rules.ceiling_floor_ms if floor_ms is None else floor_ms
        self.reset()

    def reset(self) -> None:
        self.phase = Phase.LISTENING
        self.heard = False
        self.silence = 0
        self.next_check = self.rules.check_after_ms
        self.last_text = ""
        self.stale = 0
        # Smart Turn's best score in this pause: its first check matches its training; later ones often dip.
        self.pause_best = 0.0

    def ceiling(self, transcript: str | None) -> int:
        """The silence ceiling now: shorter for a finished-looking sentence the surer Smart Turn has been."""
        r = self.rules
        if hanging(transcript) or self.pause_best <= 0:
            return r.ceiling_ms
        return max(self.floor_ms, min(r.ceiling_ms, r.ceiling_ms - int(r.ceiling_slope_ms * self.pause_best)))

    def wants_check(self) -> bool:
        """True when the caller should run Smart Turn on this frame."""
        return self.phase in (Phase.PAUSED, Phase.SOFT_END) and self.silence >= self.next_check

    def frame(self, speech: bool, ms: int, prob: float | None = None, transcript: str | None = None) -> Event | None:
        r = self.rules
        if self.phase is Phase.HARD_END:
            return None
        if transcript is not None:
            words = transcript.strip()
            if words != self.last_text:
                self.last_text, self.stale = words, 0
            elif words and speech:  # only voice over unchanged words counts: background talk, not a pause
                self.stale += ms
            limit = r.stale_ms + (r.ceiling_ms if hanging(words) else 0)
            if speech and words and self.stale >= limit:
                self.phase = Phase.HARD_END
                return Event(Phase.HARD_END, 0, "transcript unchanged")
        if speech:
            self.heard = True
            paused, self.silence, self.pause_best = self.silence, 0, 0.0
            self.next_check = r.check_after_ms
            if self.phase is not Phase.LISTENING:
                cancelled = self.phase is Phase.SOFT_END
                self.phase = Phase.LISTENING
                # silence_ms: how long the pause was, for PauseHistory.
                return Event(Phase.LISTENING, paused, "resumed, soft-end work cancelled" if cancelled else "resumed")
            return None
        if not self.heard:
            return None
        self.silence += ms
        limit = self.ceiling(transcript)
        if self.silence >= limit:
            self.phase = Phase.HARD_END
            return Event(Phase.HARD_END, self.silence, f"silence ceiling {limit} ms" if limit < r.ceiling_ms else "silence ceiling")
        if prob is not None:
            self.next_check += r.recheck_every_ms
            self.pause_best = best = max(self.pause_best, prob)
            open_end = hanging(transcript)
            weak = open_end and weakly_hanging(transcript) and best >= r.weak_prob and self.silence >= r.weak_min_silence_ms
            if weak or (best >= r.hard_prob and not open_end and self.silence >= r.hard_min_silence_ms):
                self.phase = Phase.HARD_END
                return Event(Phase.HARD_END, self.silence, f"smart turn {best:.2f}" + (f" (now {prob:.2f})" if best > prob else ""))
            if prob >= r.soft_prob and self.phase is not Phase.SOFT_END:
                self.phase = Phase.SOFT_END
                return Event(Phase.SOFT_END, self.silence, f"smart turn {prob:.2f}" + (", hanging word" if open_end else ""))
            return None
        if self.phase is Phase.LISTENING:
            self.phase = Phase.PAUSED
            return Event(Phase.PAUSED, self.silence, "silence")
        return None
