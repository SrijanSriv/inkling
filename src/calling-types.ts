import { z } from "zod";

export const phoneNumber = z.string().regex(/^\+[1-9]\d{7,14}$/);
export const callId = z.string().regex(/^C[1-9]\d{0,8}$/);
export const callSid = z.string().regex(/^CA[a-f0-9]{32}$/i);
const instant = z.number().finite().nonnegative();
export const callSpeech = z.enum(["local", "cloud"]);
export type CallSpeech = z.infer<typeof callSpeech>;
export const callPlan = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("announcement"), speech: callSpeech, text: z.string().trim().min(1).max(600).regex(/^[^<>{}`]*$/), maxSeconds: z.number().int().min(30).max(120) }),
  z.object({ kind: z.literal("personal"), speech: callSpeech, goal: z.string().trim().min(1).max(1500), maxSeconds: z.number().int().min(30).max(600) }),
  z.object({ kind: z.literal("task"), speech: callSpeech, to: phoneNumber, goal: z.string().trim().min(1).max(1500), maxSeconds: z.number().int().min(30).max(600) }),
  z.object({ kind: z.literal("reminder"), speech: callSpeech, goal: z.string().trim().min(1).max(1500), when: z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/), repeat: z.enum(["none", "daily", "weekdays", "weekly"]), maxSeconds: z.number().int().min(30).max(120) }),
]);
export type CallPlan = z.infer<typeof callPlan>;
export const approvalEvidence = z.object({ id: z.string().min(1).max(200), at: instant, plain: z.boolean(), forwarded: z.boolean(), audio: z.boolean(), private: z.boolean() });
export type ApprovalEvidence = z.infer<typeof approvalEvidence>;
export const callCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("prepare"), actor: z.string().min(1), requestId: z.string().min(1).max(200), plan: callPlan }),
  z.object({ action: z.literal("shown"), actor: z.string().min(1), id: callId }),
  z.object({ action: z.literal("approve"), actor: z.string().min(1), id: callId, evidence: approvalEvidence }),
  z.object({ action: z.literal("cancel"), actor: z.string().min(1), id: callId }),
  z.object({ action: z.literal("resolve"), actor: z.string().min(1), id: callId, evidence: approvalEvidence }),
  z.object({ action: z.literal("status"), actor: z.string().min(1) }),
  z.object({ action: z.literal("events"), actor: z.string().min(1) }),
  z.object({ action: z.literal("ack"), actor: z.string().min(1), id: z.string().min(1).max(100) }),
  z.object({ action: z.literal("session"), actor: z.string().min(1), nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/), session: z.string().min(1).max(100) }),
]);
export type CallCommand = z.infer<typeof callCommand>;
export const callReply = z.object({ ok: z.boolean(), text: z.string().max(12000), id: callId.optional(), events: z.array(z.object({ id: z.string(), text: z.string().max(6000) })).max(10).optional(), session: z.object({ id: callId, owner: z.string(), kind: z.literal("personal") }).optional() });
export type CallReply = z.infer<typeof callReply>;

export const callingSettings = z.object({
  accountSid: z.string().regex(/^AC[a-f0-9]{32}$/i), authToken: z.string().min(20),
  from: phoneNumber.refine(n => !n.startsWith("+91"), "Twilio cannot originate +91 caller IDs"),
  publicUrl: z.url().refine(u => { const v = new URL(u); return v.protocol === "https:" && !v.username && !v.password && v.pathname === "/" && !v.search && !v.hash; }, "Use a bare HTTPS origin"),
  socket: z.string().min(1), host: z.string().default("127.0.0.1"), port: z.coerce.number().int().min(1).max(65535).default(8795),
  maxSeconds: z.coerce.number().int().min(30).max(600).default(180),
  ratePerMinute: z.coerce.number().positive(), relayRatePerMinute: z.coerce.number().positive(), dailyBudget: z.coerce.number().positive(), perCallBudget: z.coerce.number().positive(),
  countryPrefixes: z.array(z.string().regex(/^[1-9]\d{0,3}$/)).min(1).max(30),
  language: z.string().regex(/^[a-z]{2}-[A-Z]{2}$/).default("en-US"),
  localSpeech: z.boolean().default(false),
});
export type CallingSettings = z.infer<typeof callingSettings>;

export function callingEnvironment(): unknown {
  return {
    accountSid: process.env.INKLING_TWILIO_ACCOUNT_SID, authToken: process.env.INKLING_TWILIO_AUTH_TOKEN,
    from: process.env.INKLING_CALLING_FROM, publicUrl: process.env.INKLING_CALLING_PUBLIC_URL,
    socket: process.env.INKLING_CALLING_SOCKET, host: process.env.INKLING_CALLING_HOST, port: process.env.INKLING_CALLING_PORT,
    maxSeconds: process.env.INKLING_CALLING_MAX_SECONDS, ratePerMinute: process.env.INKLING_CALLING_RATE_PER_MINUTE,
    relayRatePerMinute: process.env.INKLING_CALLING_RELAY_RATE_PER_MINUTE,
    dailyBudget: process.env.INKLING_CALLING_DAILY_BUDGET, perCallBudget: process.env.INKLING_CALLING_PER_CALL_BUDGET,
    countryPrefixes: (process.env.INKLING_CALLING_COUNTRY_PREFIXES || "").split(",").map(s => s.trim()).filter(Boolean),
    language: process.env.INKLING_CALLING_LANGUAGE,
    localSpeech: process.env.INKLING_CALLING_LOCAL_SPEECH === "true",
  };
}
