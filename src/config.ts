import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

if (existsSync(".env")) process.loadEnvFile(".env");

const Effort = z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]);
const Provider = z.enum(["azure", "openai", "anthropic", "gemini", "compatible"]);

/**
 * Where the models run. "azure" (the recommended default): GPT models on Azure AI Foundry. "openai": OpenAI directly.
 * "anthropic": Claude. "gemini": Google's Chat Completions API through gemini.ts.
 * "compatible": any server that speaks OpenAI's Responses API, such as a gateway (LiteLLM,
 * OpenRouter) in front of other models, or a local server; provider extras (reasoning effort, hosted web search) are
 * left out there.
 */
const provider = Provider.parse(process.env.INKLING_AI_PROVIDER ?? "azure");

export const config = {
  /** What the assistant is called, and the word that gets its attention in group chats. */
  name: process.env.INKLING_NAME ?? "inkling",
  /** Other names that also get its attention in groups, e.g. an old name while people get used to a new one. */
  aliases: (process.env.INKLING_ALIASES ?? "").split(",").map((a) => a.trim()).filter(Boolean),
  dataDir: path.resolve(process.env.INKLING_DATA_DIR ?? "data"),
  provider,
  // Model names (on Azure, deployment names; by default a deployment is named after its model).
  model: process.env.INKLING_MODEL ?? (provider === "gemini" ? "gemini-3.5-flash-lite" : provider === "anthropic" ? "claude-opus-5-5" : "gpt-5-mini"),
  transcribeModel: process.env.INKLING_TRANSCRIBE_MODEL ?? "gpt-4o-transcribe",
  reliabilityDir: process.env.INKLING_RELIABILITY_DIR || undefined,
  reliabilityKeyFile: process.env.INKLING_RELIABILITY_KEY_FILE || undefined,
  backgroundReasoning: process.env.INKLING_BACKGROUND_REASONING === "true",
  articleVoice: process.env.INKLING_ARTICLE_VOICE === "true",
  whisperUrl: process.env.INKLING_WHISPER_URL || undefined,
  // Ellie Live voice turns (live-turns.ts): off until the secret is set; the host must be loopback or Tailscale.
  liveSecret: process.env.INKLING_LIVE_SECRET || undefined,
  liveHost: process.env.INKLING_LIVE_HOST ?? "127.0.0.1",
  livePort: Number(process.env.INKLING_LIVE_PORT ?? 8792),
  liveTimeoutMs: Number(process.env.INKLING_LIVE_TIMEOUT_MS ?? 120_000),
  /** The model for the voice app's turns only (direct and ellie mode); WhatsApp keeps INKLING_MODEL. */
  liveModel: process.env.INKLING_LIVE_MODEL || undefined,
  /** Gemini only: more voice models, in order, for when one reaches its free daily limit (each model has its own). */
  liveModels: (process.env.INKLING_LIVE_MODELS ?? "").split(",").map(m => m.trim()).filter(Boolean),
  /** Voice-app turns only: send a second identical model request when the first is silent this long (0 = never). */
  liveHedgeMs: Number(process.env.INKLING_LIVE_HEDGE_MS ?? 0),
  /** Voice-app direct turns only: a second provider (any server speaking OpenAI's Responses API, such as Groq's
   * https://api.groq.com/openai/v1) for when the main one rate-limits, fails or is slow. Off unless URL and model are
   * set; the key is INKLING_LIVE_FALLBACK_API_KEY. */
  liveFallbackUrl: process.env.INKLING_LIVE_FALLBACK_URL || undefined,
  liveFallbackModel: process.env.INKLING_LIVE_FALLBACK_MODEL || undefined,
  /** Also start the fallback when the main provider has sent nothing for this long (0 = only after a failure). */
  liveFallbackAfterMs: Number(process.env.INKLING_LIVE_FALLBACK_AFTER_MS ?? 2500),
  /** Voice-app turns only: a model on your own machine (any server speaking OpenAI's Responses API, such as llama.cpp's
   * llama-server) for the conversation-only first step, which has no tools. Tool steps stay on the main provider, which
   * also answers when the local one fails or has sent nothing for INKLING_LIVE_LOCAL_AFTER_MS. Off unless URL and model
   * are set; the key is INKLING_LIVE_LOCAL_API_KEY. */
  liveLocalUrl: process.env.INKLING_LIVE_LOCAL_URL || undefined,
  liveLocalModel: process.env.INKLING_LIVE_LOCAL_MODEL || undefined,
  liveLocalAfterMs: Number(process.env.INKLING_LIVE_LOCAL_AFTER_MS ?? 2500),
  /** Speculative voice drafts stop once this many Gemini requests went out in the last minute (free keys allow 15). */
  /** Voice-app turns still running after this long get a spoken holding line; the answer still goes to WhatsApp (0 = off). */
  liveHoldMs: Number(process.env.INKLING_LIVE_HOLD_MS ?? 10_000),
  liveDraftMaxPerMinute: Number(process.env.INKLING_LIVE_DRAFT_MAX_PER_MINUTE ?? 9),
  /** Reasoning effort for the fallback model, if it reasons (gpt-oss: "low" keeps first words fast); unset = its default. */
  liveFallbackEffort: (process.env.INKLING_LIVE_FALLBACK_EFFORT || undefined) as "low" | "medium" | "high" | undefined,
  whisperSecret: process.env.INKLING_WHISPER_SECRET || undefined,
  micSource: process.env.INKLING_MIC_SOURCE || undefined,
  micWarmInput: process.env.INKLING_MIC_WARM_INPUT === "true",
  micMuteSwitch: process.env.INKLING_MIC_MUTE_SWITCH === "true",
  micSpeechStreaming: process.env.INKLING_MIC_SPEECH_STREAMING === "true",
  micSpeechFiller: process.env.INKLING_MIC_SPEECH_FILLER === "true",
  micSpeechFillerFile: process.env.INKLING_MIC_SPEECH_FILLER_FILE || undefined,
  micSpeech: process.env.INKLING_MIC_SPEECH === "true",
  micSpeechSink: process.env.INKLING_MIC_SPEECH_SINK || undefined,
  micSpeechVoice: process.env.INKLING_MIC_SPEECH_VOICE ?? "af_bella",
  micControlUrl: process.env.INKLING_MIC_CONTROL_URL?.replace(/\/$/, "") || undefined,
  micHost: process.env.INKLING_MIC_HOST ?? "127.0.0.1",
  micPort: Number(process.env.INKLING_MIC_PORT ?? 8792),
  micTlsCert: process.env.INKLING_MIC_TLS_CERT || undefined,
  micTlsKey: process.env.INKLING_MIC_TLS_KEY || undefined,
  micCompareCommand: process.env.INKLING_MIC_COMPARE_COMMAND || undefined,
  micReviewModel: process.env.INKLING_MIC_REVIEW_MODEL || undefined,
  micReviewReference: process.env.INKLING_MIC_REVIEW_REFERENCE || undefined,
  micConversation: process.env.INKLING_MIC_CONVERSATION === "true",
  micEffort: process.env.INKLING_MIC_EFFORT ? Effort.parse(process.env.INKLING_MIC_EFFORT) : undefined,
  micIncremental: process.env.INKLING_MIC_INCREMENTAL === "true",
  micCompact: process.env.INKLING_MIC_COMPACT === "true",
  voiceReplies: process.env.INKLING_VOICE_REPLIES ?? (process.env.INKLING_WHISPER_URL ? "text" : "auto"),
  ttsModel: process.env.INKLING_TTS_MODEL ?? "gpt-4o-mini-tts",
  // Unset: FLUX.1-Kontext-pro on Azure, gpt-image-1 on OpenAI (images.ts).
  imageModel: process.env.INKLING_IMAGE_MODEL || undefined,
  // Live web search is the provider's hosted search tool (Azure, OpenAI and Claude have one); off by default elsewhere.
  webSearch: process.env.INKLING_WEB_SEARCH ? process.env.INKLING_WEB_SEARCH !== "off" : !["compatible", "gemini"].includes(provider),
  // How hard the model reasons before replying. Which levels exist depends on the model.
  effort: Effort.parse(process.env.INKLING_EFFORT ?? (provider === "gemini" ? "minimal" : "medium")),
  // Web search is billed per search (Grounding with Bing); stop offering it after this many a day.
  dailySearches: Number(process.env.INKLING_DAILY_SEARCHES ?? 50),
  logLevel: process.env.LOG_LEVEL ?? "info",
  // Where people's browsers reach the Google sign-in callback. localhost works for whoever is on this computer;
  // friends on their own phones need a public HTTPS address (see README).
  publicUrl: (process.env.INKLING_PUBLIC_URL ?? "http://localhost:8787").replace(/\/$/, ""),
  // Optional assistant mailbox: shared sending, never shared inbox access.
  mailUserId: process.env.INKLING_MAIL_USER_ID || undefined,
  mailAccount: process.env.INKLING_MAIL_ACCOUNT?.trim().toLowerCase() || undefined,
  mailGroups: (process.env.INKLING_MAIL_GROUPS ?? "").split(",").map(s => s.trim()).filter(Boolean),
  mailReview: process.env.INKLING_MAIL_REVIEW_ENABLED === "true",
  // User id to text when inkling starts (e.g. after a deploy), so you know it's live. Empty for none.
  announceTo: process.env.INKLING_ANNOUNCE_TO || undefined,
  host: process.env.INKLING_HOST ?? "127.0.0.1",
  port: Number(process.env.INKLING_PORT ?? process.env.PORT ?? 8787), // App Service sets PORT
  /** The commit this copy runs: written into the deploy as version.json, so deploys can check what's live. */
  version: readVersion(),
  // Self-changes: the assistant asks GitHub Actions to run Claude Code on its own repo (see changes.ts).
  // Off unless both are set: the repo ("owner/name", your own copy of inkling) and a token scoped to it.
  githubRepo: process.env.INKLING_GITHUB_REPO || undefined,
  githubToken: process.env.INKLING_GITHUB_TOKEN || undefined,
  // Websites: the assistant's browser service (browser/, deployed separately) and the model that drives it. Off without them.
  browserUrl: (process.env.INKLING_BROWSER_URL ?? "").replace(/\/$/, "") || undefined,
  // Optional phone-facing address when the API travels through a private SSH tunnel.
  browserLiveUrl: (process.env.INKLING_BROWSER_LIVE_URL ?? process.env.INKLING_BROWSER_URL ?? "").replace(/\/$/, "") || undefined,
  browserSecret: process.env.INKLING_BROWSER_SECRET || undefined,
  // General coding jobs run on a separate laptop worker. Owner's private chat only.
  codingUrl: (process.env.INKLING_CODING_URL ?? "").replace(/\/$/, "") || undefined,
  codingSecret: process.env.INKLING_CODING_SECRET || undefined,
  callingEnabled: process.env.INKLING_CALLING_ENABLED === "true",
  callingSocket: process.env.INKLING_CALLING_SOCKET || undefined,
  // Household shopping is separate from personal inboxes and is off until explicitly configured.
  shoppingProvider: process.env.INKLING_SHOPPING_PROVIDER === "instamart" ? "instamart" : undefined,
  zeptoEnabled: process.env.INKLING_ZEPTO_ENABLED === "true",
  zeptoGroupId: process.env.INKLING_ZEPTO_GROUP_ID || undefined,
  zeptoAccountUserId: process.env.INKLING_ZEPTO_ACCOUNT_USER_ID || undefined,
  zeptoOrderLimit: process.env.INKLING_ZEPTO_ORDER_LIMIT ? Number(process.env.INKLING_ZEPTO_ORDER_LIMIT) : undefined,
  zeptoDailyLimit: process.env.INKLING_ZEPTO_DAILY_LIMIT ? Number(process.env.INKLING_ZEPTO_DAILY_LIMIT) : undefined,
  // Native music socket or custom player commands. Off until configured.
  musicSocket: process.env.INKLING_MUSIC_SOCKET || undefined,
  musicCommands: process.env.INKLING_MUSIC_COMMANDS || undefined,
  // ElevenLabs voices (voice.ts): spoken replies to voice notes and urgent reminders. Off without a key, and then
  // urgent reminders use the provider's own voice (INKLING_TTS_MODEL) and replies stay as text.
  elevenLabsKey: process.env.INKLING_ELEVENLABS_API_KEY || undefined,
  elevenLabsVoice: process.env.INKLING_ELEVENLABS_VOICE ?? "JBFqnCBsd6RMkjVDRZzb",
  elevenLabsModel: process.env.INKLING_ELEVENLABS_MODEL ?? "eleven_flash_v2_5",
  webModel: process.env.INKLING_WEB_MODEL ?? (provider === "gemini" ? process.env.INKLING_MODEL ?? "gemini-3.5-flash-lite" : provider === "compatible" ? process.env.INKLING_MODEL ?? "gpt-5-mini" : provider === "anthropic" ? "claude-opus-5-5" : "gpt-5.4-mini"),
  // Optional analytics (src/analytics.ts, and visit counts on assets/home.html): a PostHog project key. Off when unset.
  posthogKey: process.env.INKLING_POSTHOG_KEY || undefined,
  /** Messages a day a stranger can send in a private chat as a guest (guests.ts). 0, the default, means the waiting list instead. */
  guestMessages: Math.max(0, Number(process.env.INKLING_GUEST_MESSAGES ?? 0) || 0),
  /** Google invites asked for in a group go straight away instead of waiting for the asker's yes in a private chat. Off by default. */
  groupInvitesNow: process.env.INKLING_GROUP_INVITES_NOW === "true",
  /** Groups with someone from the list in them answer everyone there unless an admin closes them. Off by default. */
  openGroups: process.env.INKLING_OPEN_GROUPS === "true",
  /** Where the source code is, for people who'd rather run their own copy (waiting list and guest messages). */
  sourceUrl: process.env.INKLING_SOURCE_URL ?? "https://github.com/inklingfree/inkling",
  posthogHost: (process.env.INKLING_POSTHOG_HOST ?? "https://us.i.posthog.com").replace(/\/$/, ""),
};

function readVersion(): string {
  try {
    return (JSON.parse(readFileSync("version.json", "utf8")) as { sha?: string }).sha ?? "dev";
  } catch {
    return "dev";
  }
}

const User = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, "lowercase letters, digits and dashes"),
  name: z.string(),
  phone: z.string().regex(/^\d{7,15}$/, "digits only, country code first, no + or spaces"),
  timezone: z.string().default(Intl.DateTimeFormat().resolvedOptions().timeZone),
  /** Extra numbers for the same person (e.g. a home and an overseas SIM). */
  otherPhones: z.array(z.string().regex(/^\d{7,15}$/)).default([]),
  /** Where they're based, e.g. "Didsbury, Manchester". Used for local search results. */
  city: z.string().optional(),
  postcode: z.string().optional(),
  /** Local time for the morning brief, "HH:MM". Unset means no brief. */
  briefTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  /** The language they usually speak, e.g. "Spanish". Helps with voice notes and replies. */
  language: z.string().optional(),
  /** Most the assistant may spend in one purchase on a website, in their currency. Buying is off until they set it. */
  spendLimit: z.number().positive().optional(),
  /** Admins can add and remove people by messaging the assistant. */
  admin: z.boolean().default(false),
  /** The one person who can make admins and ask the assistant to change its own code. Always an admin too. */
  owner: z.boolean().default(false),
});

export type User = z.infer<typeof User>;

const UsersFile = z.object({ users: z.array(User) });

const usersPath = path.join(config.dataDir, "users.json");
let cached: { mtimeMs: number; users: User[] } | undefined;

/** Re-reads data/users.json whenever it changes, so friends can be added without a restart. */
export function getUsers(): User[] {
  if (!existsSync(usersPath)) {
    throw new Error(`Missing ${usersPath}. Copy users.example.json there and fill it in.`);
  }
  const { mtimeMs } = statSync(usersPath);
  if (cached?.mtimeMs !== mtimeMs) {
    const { users } = UsersFile.parse(JSON.parse(readFileSync(usersPath, "utf8")));
    cached = { mtimeMs, users };
  }
  return cached.users;
}

export function saveUsers(users: User[]): void {
  writeFileSync(`${usersPath}.tmp`, `${JSON.stringify({ users }, null, 2)}\n`);
  renameSync(`${usersPath}.tmp`, usersPath);
  cached = undefined;
}

export const phonesOf = (u: User) => [u.phone, ...u.otherPhones];

export function findUserByPhone(phone: string): User | undefined {
  return getUsers().find((u) => phonesOf(u).includes(phone));
}
