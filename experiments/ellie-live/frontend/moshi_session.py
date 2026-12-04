"""One continuous Moshi (MLX) session, stepped one 80 ms frame at a time.

Injection works through Moshi's own text stream ("inner monologue"): the depth transformer generates each audio
frame conditioned on the text token of that step, so returning queued text tokens from the text sampler makes the
model speak them in its own voice, with no restart and no change to the KV cache other than ordinary generation.
"""
from collections import deque
from dataclasses import dataclass
import time

import mlx.core as mx
import mlx.nn as nn
import numpy as np
import rustymimi
import sentencepiece
from huggingface_hub import hf_hub_download
from moshi_mlx import models, utils

FRAME = 1920  # 80 ms at 24 kHz
RATE = 24000
EPAD, PAD = 0, 3


@dataclass
class Step:
    index: int
    text_id: int
    piece: str | None
    forced: bool
    pcm: np.ndarray | None
    step_ms: float


class ForcingSampler:
    """Samples normally unless injected tokens are queued, then returns them in order."""

    def __init__(self, inner: utils.Sampler):
        self.inner = inner
        self.queue: deque[int] = deque()
        self.last_forced = False

    def __call__(self, logits: mx.array):
        if self.queue:
            self.last_forced = True
            return mx.array([[self.queue.popleft()]], dtype=mx.int32), logits
        self.last_forced = False
        return self.inner(logits)


def word_schedule(sp, text: str, frames_per_word: float, frames_per_char: float) -> list[int]:
    """Moshi's text stream: EPAD right before a word, its pieces, then PAD until the word's audio would end."""
    out: list[int] = []
    for word in text.split():
        pieces = sp.encode(word)
        span = max(len(pieces) + 1, round(frames_per_word + frames_per_char * len(word)))
        out += [EPAD, *pieces] + [PAD] * (span - len(pieces) - 1)
    return out + [PAD] * 4


class MoshiSession:
    def __init__(self, repo: str = "kyutai/moshiko-mlx-q4", quant: int = 4, seed: int = 299792458,
                 text_temp: float = 0.7, audio_temp: float = 0.8, max_steps: int = 30000,
                 local_dir: str | None = None, context: int | None = None):
        mx.random.seed(seed)
        t0 = time.monotonic()
        path = (lambda f: f"{local_dir}/{f}") if local_dir else (lambda f: hf_hub_download(repo, f))
        self.sp = sentencepiece.SentencePieceProcessor(path("tokenizer_spm_32k_3.model"))
        cfg = models.config_v0_1()
        if context is not None:
            cfg.transformer.context = context
        self.model = models.Lm(cfg)
        self.model.set_dtype(mx.bfloat16)
        nn.quantize(self.model, bits=quant, group_size=32 if quant == 4 else 64)
        self.model.load_weights(path(f"model.q{quant}.safetensors"), strict=True)
        self.model.warmup()
        self.mimi_path = path("tokenizer-e351c8d8-checkpoint125.safetensors")
        self.text_sampler = ForcingSampler(utils.Sampler(top_k=25, temp=text_temp))
        self.audio_sampler = utils.Sampler(top_k=250, temp=audio_temp)
        self.max_steps = max_steps
        self.reset()
        self.load_s = time.monotonic() - t0

    def reset(self) -> None:
        """A fresh conversation on the loaded weights: clears KV caches, codec state and any queued injection."""
        for c in self.model.transformer_cache:
            c.reset()
        # rustymimi 0.4.1 streams fail after 4096 frames (an 8192-position table, two per frame), so a new
        # conversation gets a new codec. A single session is still capped at 4096 frames (5.46 min).
        self.mimi = rustymimi.Tokenizer(self.mimi_path, num_codebooks=8)
        self.text_sampler.queue.clear()
        self.gen = models.LmGen(model=self.model, max_steps=self.max_steps, text_sampler=self.text_sampler,
                                audio_sampler=self.audio_sampler, check=False)
        self.index = 0

    def inject(self, text: str, frames_per_word: float = 3.0, frames_per_char: float = 0.45) -> int:
        tokens = word_schedule(self.sp, text, frames_per_word, frames_per_char)
        self.text_sampler.queue.extend(tokens)
        return len(tokens)

    @property
    def injecting(self) -> bool:
        return bool(self.text_sampler.queue)

    def step(self, pcm_in: np.ndarray) -> Step:
        t0 = time.perf_counter()
        codes = self.mimi.encode_step(pcm_in.astype(np.float32)[None, None, :])
        codes = mx.array(codes).transpose(0, 2, 1)[:, :, :8]
        text = self.gen.step(codes[0])
        text_id = int(text[0].item())
        audio = self.gen.last_audio_tokens()
        pcm = None
        if audio is not None:
            pcm = self.mimi.decode_step(np.array(audio[:, :, None]).astype(np.uint32))[0, 0]
        step_ms = (time.perf_counter() - t0) * 1000
        piece = None if text_id in (EPAD, PAD) else self.sp.id_to_piece(text_id).replace("▁", " ")
        s = Step(self.index, text_id, piece, self.text_sampler.last_forced, pcm, step_ms)
        self.index += 1
        return s
