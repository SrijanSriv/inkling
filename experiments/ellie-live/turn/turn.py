"""End-of-turn detection for Ellie Live's voice frontend: acoustic VAD finds silence, Smart Turn v3.2 judges
whether the speech before it is a finished turn, and a silence ceiling ends any turn the model keeps open.

Why three signals: silence alone cannot tell "um..." from a finished sentence (it cut 16 of 16 hesitations at
300 ms), and the streaming recognizer's own end-of-utterance head is either fast and cuts hesitations or safe and
slow (iPhone: 10 of 16 cut at 0.49 s, 2 of 16 at 1.45 s). Smart Turn looks at the last 8 s of audio, prosody
included, so it can say "not finished" during a trailing "um" and "finished" after a falling sentence end.

Everything runs on the audio clock in 32 ms frames, so results do not depend on machine speed; model compute is
timed separately.
"""
from dataclasses import dataclass, field
from enum import Enum
import time

import numpy as np
import onnxruntime as ort
from silero_vad import load_silero_vad
import torch
from transformers import WhisperFeatureExtractor

SR = 16000
FRAME = 512  # 32 ms, Silero's window
FRAME_MS = FRAME * 1000 // SR


class State(Enum):
    IDLE = "idle"  # nobody talking yet
    SPEAKING = "speaking"
    PAUSED = "paused"  # silence after speech, turn still open
    ENDED = "ended"


@dataclass
class Policy:
    vad_on: float = 0.5  # Silero probability that counts as speech
    min_speech_ms: int = 96  # ignore clicks shorter than this
    check_after_ms: int = 200  # first Smart Turn check after this much silence
    recheck_every_ms: int = 160  # later checks while the pause lasts
    end_prob: float = 0.5  # Smart Turn "complete" probability that ends the turn
    max_silence_ms: int = 1600  # end the turn anyway after this much silence


@dataclass
class Decision:
    state: State
    at_ms: int  # audio time of the frame that produced this state
    prob: float | None = None  # last Smart Turn probability
    reason: str = ""


@dataclass
class TurnDetector:
    policy: Policy = field(default_factory=Policy)
    model_path: str = ""

    def __post_init__(self):
        so = ort.SessionOptions()
        so.inter_op_num_threads = 1
        so.intra_op_num_threads = 1
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.session = ort.InferenceSession(self.model_path, sess_options=so)
        self.features = WhisperFeatureExtractor(chunk_length=8)
        self.vad = load_silero_vad()
        self.turn_ms: list[float] = []  # compute per Smart Turn call
        self.reset()

    def reset(self) -> None:
        self.vad.reset_states()
        self.audio: list[np.ndarray] = []
        self.state = State.IDLE
        self.t_ms = 0
        self.speech_run = 0
        self.silence_ms = 0
        self.next_check_ms = self.policy.check_after_ms
        self.last_prob: float | None = None

    def smart_turn(self) -> float:
        a = np.concatenate(self.audio)[-8 * SR:]
        t0 = time.perf_counter()
        x = self.features(a, sampling_rate=SR, return_tensors="np", padding="max_length", max_length=8 * SR,
                          truncation=True, do_normalize=True).input_features.astype(np.float32)
        p = float(self.session.run(None, {"input_features": x})[0].reshape(-1)[0])
        self.turn_ms.append((time.perf_counter() - t0) * 1000)
        return p

    def push(self, frame: np.ndarray) -> Decision | None:
        """Feeds one 32 ms frame; returns a Decision when the state changes, else None."""
        p = self.policy
        self.audio.append(frame)
        self.t_ms += FRAME_MS
        speech = self.vad(torch.from_numpy(frame), SR).item() >= p.vad_on
        if self.state is State.ENDED:
            return None
        if speech:
            self.speech_run += FRAME_MS
            self.silence_ms = 0
            self.next_check_ms = p.check_after_ms
            if self.speech_run >= p.min_speech_ms and self.state is not State.SPEAKING:
                self.state = State.SPEAKING
                return Decision(State.SPEAKING, self.t_ms, self.last_prob, "speech")
            return None
        self.speech_run = 0
        if self.state is State.IDLE:
            return None
        self.silence_ms += FRAME_MS
        changed = None
        if self.state is State.SPEAKING:
            self.state = State.PAUSED
            changed = Decision(State.PAUSED, self.t_ms, None, "silence")
        if self.silence_ms >= p.max_silence_ms:
            self.state = State.ENDED
            return Decision(State.ENDED, self.t_ms, self.last_prob, "silence ceiling")
        if self.silence_ms >= self.next_check_ms:
            self.next_check_ms += p.recheck_every_ms
            self.last_prob = self.smart_turn()
            if self.last_prob >= p.end_prob:
                self.state = State.ENDED
                return Decision(State.ENDED, self.t_ms, self.last_prob, "smart turn")
        return changed

    def run(self, audio: np.ndarray) -> list[Decision]:
        """Whole clip through the detector, frame by frame, stopping at the first end of turn."""
        self.reset()
        out = []
        for i in range(0, len(audio) - FRAME + 1, FRAME):
            d = self.push(audio[i:i + FRAME].astype(np.float32))
            if d:
                out.append(d)
                if d.state is State.ENDED:
                    break
        return out
