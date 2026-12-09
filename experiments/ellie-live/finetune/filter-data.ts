// Keep only made-up turns that production would give the local model, and replies production would keep.
import { readFileSync, writeFileSync } from "node:fs";
import { voiceTask, voiceLookup, localFits, voiceReply, LOCAL_CLAIM } from "./voice-context.js";
const words = (s: string) => s.split(") ").slice(1).join(") ");
const reaches = (s: string) => { const w = words(s); return !voiceTask(w) && !voiceLookup(w) && localFits(w); };
const why: Record<string, number> = {};
const kept = readFileSync(process.env.IN!, "utf8").split("\n").filter(Boolean).filter(l => {
  const m = JSON.parse(l).messages as { role: string; content: string }[];
  const users = m.filter(x => x.role === "user"), replies = m.filter(x => x.role === "assistant");
  const reason = !users.every(u => reaches(u.content)) ? "routed away" : replies.some(r => voiceReply(r.content)?.kind !== "reply") ? "tools or refusal"
    : replies.some(r => LOCAL_CLAIM.test(r.content)) ? "claims an action" : "";
  if (reason) why[reason] = (why[reason] ?? 0) + 1;
  return !reason;
});
writeFileSync(process.env.OUT!, kept.join("\n") + "\n");
console.error(kept.length, "kept", JSON.stringify(why));
