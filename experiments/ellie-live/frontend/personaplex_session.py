"""PersonaPlex on MLX: moshiko's session plus PersonaPlex's system prompt.

Before a conversation PersonaPlex runs a prompt phase (nvidia/personaplex, moshi/models/lm.py,
`step_system_prompts` without prefill): the saved voice-prompt embeddings frame by frame, 0.5 s of silence, the
persona text one token per frame inside "<system> ... <system>", then 0.5 s of silence. During every prompt frame
the assistant's audio is the silence codes, the user's audio is the 440 Hz sine codes, and the text is PAD unless a
prompt token is forced. The outputs are discarded; only the transformer's KV cache keeps the prompt.

Injection after the prompt is unchanged: the same text-stream forcing as moshi_session.py.
Weights: personaplex_convert.py output. Voices: the 18 `.pt` prompts saved as .npy (weights-only load).
"""
import mlx.core as mx
import numpy as np

from moshi_session import PAD, MoshiSession

SILENCE_TOKENS = [948, 243, 1178, 546, 1736, 1030, 1978, 2008]
SINE_TOKENS = [430, 1268, 381, 1611, 1095, 1495, 56, 472]
SILENCE_FRAMES = 6  # int(0.5 s * 12.5 Hz)
DEFAULT_PERSONA = "You are Ellie, a helpful and friendly assistant. Answer questions clearly and briefly."


class PersonaPlexSession(MoshiSession):
    def __init__(self, local_dir: str, voice_dir: str, voice: str = "NATF2", persona: str = DEFAULT_PERSONA, **kw):
        self.voice_dir, self.voice, self.persona = voice_dir, voice, persona
        self.prompt_frames = 0
        super().__init__(local_dir=local_dir, context=2048, **kw)

    def reset(self) -> None:
        super().reset()
        if hasattr(self, "voice"):
            self.system_prompt()

    def _frame(self, text_id: int = PAD, embedding: np.ndarray | None = None) -> None:
        m = self.model
        if embedding is not None:
            xs = mx.array(embedding, dtype=mx.bfloat16).reshape(1, 1, -1)
        else:
            xs = m.text_emb(mx.array([[text_id]]))
            for tok, emb in zip(SILENCE_TOKENS + SINE_TOKENS, m.audio_embs):
                xs = xs + emb(mx.array([[tok]]))
        mx.eval(m.transformer(xs, cache=m.transformer_cache))
        self.prompt_frames += 1

    def system_prompt(self) -> None:
        self.prompt_frames = 0
        for e in np.load(f"{self.voice_dir}/{self.voice}.npy"):
            self._frame(embedding=e)
        for _ in range(SILENCE_FRAMES):
            self._frame()
        for tok in self.sp.encode(f"<system> {self.persona} <system>"):
            self._frame(text_id=tok)
        for _ in range(SILENCE_FRAMES):
            self._frame()
