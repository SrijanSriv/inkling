# Research matrix: voice models and orchestration for ellie live

Back to the [main note](INDEX.md). Research date: 2026-12-04. Words follow the main note's word list.

Each row says where a fact came from. "Read" means a primary page, model card or file listing was read on 2026-12-04. "Measured" means this project ran it on the hardware below. "Claimed" means the source states it and this project has not reproduced it.

## Hardware this project can use

| Machine | Facts (measured 2026-12-04) | Role it can play |
| --- | --- | --- |
| macbook air | apple M1, 8 cores (4 performance), 7-core GPU, 16 GB unified memory, no fan, macOS 27.2.1, 13.9 GB free disk at start | voice frontend, MLX and Metal inference |
| llm-server | i5-9300H, GTX 1650 4 GB (2,032 MiB used by two whisper services), 14 GiB RAM (10 GiB available), root disk 92% full (7.7 GB free), 903 GB free HDD at `/srv/cloud` (root-owned) | storage, CUDA ASR, Kokoro, small models |
| raspberry pi 5 | 2 GB RAM, 608 MB available, runs ellie (`inkling`) with gemini-3.5-flash-lite | ellie backend only |
| iphone 15 plus | on tailscale; not inspected | not used in phase 0 |

## Native and tandem speech models

| Model | What it is | Size and weights | Licence (code / weights) | Full duplex | Runtime injection of new text | Fits this hardware | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| moshi (kyutai) | speech-text model; 7B temporal transformer, depth transformer, mimi codec at 12.5 Hz | `moshiko-mlx-q4` 5.19 GB, q8 8.55 GB | MIT / CC-BY 4.0 | yes | no API; the inner monologue is the model's own text stream | runs on the M1; misses the 80 ms frame deadline (see results) | read, measured |
| moshirag (kyutai) | moshi fine-tuned to emit `<ret>`; a reference encoder output is added to the transformer input | `moshika-rag-pytorch-bf16` 15.79 GB; no MLX build | MIT / CC-BY 4.0 | yes | yes, trained for it; results later than about 3 s degrade (claimed) | no: README asks for a 24 GB GPU | read |
| kame (sakana) | moshi frontend trained to accept backend "oracle" text | `SakanaAI/kame` 31.28 GB | MIT / not stated | yes | yes, trained; injection stream not documented | no: CUDA, 31 GB, needs OpenAI and Google STT keys | read |
| personaplex (nvidia) | moshi fine-tune with text role prompt and voice prompt | `personaplex-7b-v1` 17.13 GB, gated | MIT / NVIDIA open model licence | yes; FDB v1 interruption TOR 1.000 (claimed) | system prompt fixed at session start | same 7B compute as moshi; 17 GB download exceeds Mac free disk | read |
| personaplex-mlx (community) | MLX port, 4 to 8-bit | needs the 17 GB source weights | MIT | yes | not documented | same deadline problem as moshi expected (guess) | read; 4 commits, no releases |
| sophon-realtime v1 | 4B or 32B "brain" plus a speech model | 4B flash build uses a 24 GB config | Apache-2.0 | yes (claimed) | GPT-Live style delegation (claimed) | no | read |
| nemotronlabs voicechat 11B | full duplex with tool calling | 11B | OpenMDW (claimed) | yes (claimed) | tool calls (claimed) | no | read (third-party summary only) |
| arXiv 2609.19334 (nvidia) | duplex speech-to-text frontend emits `<tc_bos>`, backend result prefilled, streaming TTS | 9B backbone; no weights statement found | not stated | yes | yes, trained (8.5k h tool dialogues) | no | read |
| lfm2.5-audio-1.5B | turn-based speech in and out | 1.07 GB q4 | measured earlier in this repo | no (turn-based) | text context only | yes on llm-server CPU, first audio 1.5 to 3.0 s | measured (2026-10-14, `docs/lfm-audio-benchmark-results.md`) |

## Orchestration and evaluation

| Item | What it gives ellie live | Licence | Reuse decision | Status |
| --- | --- | --- | --- | --- |
| gpt-live delegation docs | event model: `session.delegation.created`, then `commentary`, `thinking` or `instructions` appends; acks wait for context injection, not playback | docs only | copy the three result kinds as the frontend contract | read |
| openai duplex eval cookbook | crawl, walk, run levels; `response_latency_ms` from end of audible caller speech; `floor_hold_silence_ms`; scenario JSON | MIT (cookbook) | adopt the metric definitions and scenario shape | read |
| qwen audio agent v2.1.0 | foreground and background runtime in Node; tools `spawn_thinking`, `update_agent_task`, `cancel_agent_task`; results held for a safe duplex window | Apache-2.0 | adopt its state names and its rule that interruption never cancels; do not adopt the gateway, which assumes a hosted realtime model | read |
| full-duplex-bench v1, v1.5 | pause, backchannel, turn-taking, interruption tasks on `input.wav` to time-aligned `output.wav` | code from the authors; CANDOR subset gated and not redistributable | use the synthetic and v1.5 subsets with the moshi frame-clocked runner | read |
| full-duplex-bench v3 | tool use under disfluency; 100 examples; Pass@1, tool F1 | data licence not stated | needs LiveKit cloud credentials; later | read |
| silero vad 6.2.0 | 2 MB VAD, 32 ms windows at 16 kHz | MIT | used in the cascade turn benchmark | read, installed |
| smart turn v3.2 | 8M-parameter end-of-turn classifier, 23 languages including Hindi | BSD-2-Clause | next turn-detection experiment | read |

## Cascade components

| Component | Facts | Status |
| --- | --- | --- |
| kokoro 82M | Apache-2.0; English and Hindi voices; already deployed on llm-server (CPU, full-WAV responses) | measured on the M1 (see results) |
| whisper large-v3-turbo q5_0 | already on llm-server; copied to the Mac; used as the ASR judge and the cascade ASR | measured |
| kyutai stt-1b-en_fr (MLX) | streaming ASR with semantic VAD, 0.5 s delay, 2.36 GB; English and French only | read |
| pocket tts (kyutai) | 0.24 GB; gated on Hugging Face, so it needs a licence acceptance from the account owner | read, not downloaded |
| voxtream2 | full-stream TTS; 74 ms first packet on an RTX 3090 and about 4.2 GB (claimed) | read |
| qwen3-tts, fish audio | not checked in this round | open |

## Gaps in this matrix

1. Hindi and hinglish support is unverified for every full-duplex model. Moshi, moshirag, kame and personaplex are English-only per their pages.
2. Independent benchmark numbers exist only from full-duplex-bench tables. Their column mapping was reconstructed from a text dump, so the values need a check against the rendered page.
3. Qwen3-TTS and fish audio were not researched in this round.
