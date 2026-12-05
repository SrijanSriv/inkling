# Where each part of ellie live runs

Back to [INDEX.md](INDEX.md). Decided 2026-12-05, from the conversations in [phone-2026-12-05.md](phone-2026-12-05.md)
and the research report `reports/Server side voice assistant architecture.md`.

| Part | Runs on | Why |
| --- | --- | --- |
| Microphone, echo cancellation, voice detection, turn end, speech recognition | iphone | Only the phone has the speaker reference, and the turn decision needs no network. |
| Voice (kokoro), thinking sounds, playback | iphone | First audio 0.3 to 0.6 s on the phone; only the phone knows what was heard. |
| The brain: prompt, memory, tools, permission checks | pi | The pi holds whatsapp, the saved notes, google tokens and the permission rules, and it is always on. |
| The model | gemini 3.1 flash-lite, hosted | 0.7 to 3.6 s to first words from the pi; a second request after 1.2 s cuts the tail (#19). |
| The mac | nothing yet | The mac is not always on. Its only planned job is a local fallback model, which the measurements do not yet justify. |

## Why the pi stays

1. The pi adds about 0.2 s per turn: the phone's request reached the pi 0.22 s after it was sent (one turn, clocks not synced), and the pi reaches google in 8 ms.
2. The model's own wait is 0.7 to 3.6 s, so removing the pi would save under a tenth of a turn.
3. A phone-and-mac setup would move memory, tools and permissions to a machine that sleeps, and would duplicate the pi's permission rules.

## What would change this

1. `tailscale ping` from the phone on mobile data shows a relayed (DERP) path of 200 ms or more.
2. The mac becomes an always-on server with a local model that beats the hosted model's tail.
