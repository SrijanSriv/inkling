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
