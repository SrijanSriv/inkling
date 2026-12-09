# Distilling Ellie's local voice model into Qwen3.5 2B

Goal: speed. On the GTX 1650 the 2B reads prompts about 2.6x and writes about 2x faster than the 4B.

1. Made-up people (fake names, cities, notes) and made-up spoken requests across 46 topics (Gemini wrote the requests).
2. `make-data.ts` sends each turn, with Ellie's real voice prompt for that fake person, to the current local model
   (Qwen3.5 4B, thinking off) and keeps its reply. Copy it into `src/` to run it.
3. `filter-data.ts` keeps only turns production would give the local model (no actions, own-data questions,
   lookups or sums) and replies production would keep (no tool marker, refusal or claimed action):
   864 of 1,615 turns.
4. `ellie-2b-lora.ipynb` trains a LoRA on the 2B in Colab (T4) on Ellie's replies only, and exports a Q4_K_M GGUF.

Nothing here comes from real chats.

## Result (2026-12-09)

- Training: 804 turns, 1 epoch, 101 steps on a T4 in 24 minutes; loss 1.72 to about 1.3.
- Unsloth's own GGUF export does not load in the llama.cpp on llm-server (`ssm_beta.weight not found`). Instead, the
  LoRA alone is converted with `convert_lora_to_gguf.py` from llm-server's exact llama.cpp commit (32 MB), and
  llama-server runs the plain 2B with `--lora`.
- 60 held-out turns, each prompt read from scratch, first words: 4B median 1.03 s (p90 1.63); tuned 2B 0.44 s
  (p90 0.99); plain 2B 0.38 s (p90 0.83). The adapter costs about 0.07 s; merging it would remove that.
- By eye on 12 turns: the tuned 2B keeps Ellie's style (Hinglish, short, names, no line breaks) where the plain 2B
  drifts; facts are about as shaky as the 4B's, which is the teacher's limit.
