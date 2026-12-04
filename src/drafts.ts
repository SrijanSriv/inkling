// Things waiting for a person's yes before they happen: a WhatsApp message as them, an email, a Google invite,
// the final step on a website (pay, book, submit), or a change to the assistant itself. Code shows them exactly what will happen; confirm_send (agent.ts) only acts in a
// later message that starts with a yes, before the draft expires. Encrypted on disk, one per person.
import path from "node:path";
import { z } from "zod";
import { config } from "./config.js";
import { readSealedJson, writeSealedJson } from "./vault.js";

const DraftSchema = z.object({
  kind: z.enum(["whatsapp", "email", "invite", "change", "deploy", "undo", "web"]),
  /** WhatsApp jid, email address, event id or change id. */
  to: z.string(),
  name: z.string(),
  subject: z.string().optional(),
  from: z.string().optional(),
  /** Shared assistant mail is re-authorized for this requester and originating group before sending. */
  emailShared: z.boolean().optional(),
  emailGroupId: z.string().optional(),
  /** An API message id, never a model-invented SMTP header. Revalidated at send time. */
  emailReplyMessageId: z.string().optional(),
  emailReviewId: z.string().optional(),
  text: z.string(),
  /** For a Google Calendar invite: the call to make once they say yes. */
  invite: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.number().finite().nonnegative(),
  /** How long the yes counts for; 30 minutes unless set. */
  ttlMs: z.number().positive().max(24 * 60 * 60_000).optional(),
});
export type Draft = z.infer<typeof DraftSchema>;

const file = () => path.join(config.dataDir, "drafts.json");
const Entries = z.array(z.tuple([z.string(), DraftSchema])).max(4096);
function load(): [string, Draft][] {
  return Entries.parse(readSealedJson<unknown>(file(), [])).filter(([, draft]) => !draftExpired(draft));
}

// Read on access so a process starting during handoff never caches an old confirmation.
// Persist deletion before an outgoing action: a restart must not replay an approved send.
export const drafts = {
  get(id: string): Draft | undefined { return load().find(([key]) => key === id)?.[1]; },
  has(id: string): boolean { return load().some(([key]) => key === id); },
  set(id: string, draft: Draft): void {
    writeSealedJson(file(), [...load().filter(([key]) => key !== id), [id, DraftSchema.parse(draft)]]);
  },
  delete(id: string): boolean {
    const before = load(), after = before.filter(([key]) => key !== id);
    if (before.length === after.length) return false;
    writeSealedJson(file(), after);
    return true;
  },
};

export const YES = /^\s*(yes|yeah|yep|yup|ya|y|sure|ok|okay|send( it)?|go( ahead)?|do it|deploy( it)?|please do|👍|✅)\b/i;

export const draftExpired = (d: Draft) => Date.now() - d.createdAt > (d.ttlMs ?? 30 * 60_000);

/** A yes with edits/conditions must never send the old email. */
export function mailApproval(text: string, reviewId?: string): boolean {
  const words = text.replace(/^\[[^\]]*\]\s*/gm, "").trim();
  const named = words.match(/\bM\d+\b/gi) || [];
  if (named.some(id => id.toUpperCase() !== reviewId)) return false;
  return /^(?:(?:yes|yeah|yep|yup|sure|ok|okay)(?:[,\s]+(?:please\s+)?(?:send|email|reply)(?:\s+(?:it|that|this|the email|the reply|email|mail|reply))?(?:\s+M\d+)?)?|send(?:\s+(?:it|the email|the reply|email|mail))?(?:\s+M\d+)?|go ahead)[\s.!]*$/i.test(words);
}
