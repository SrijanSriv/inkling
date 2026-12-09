// Ellie Live: a voice frontend on the owner's own devices sends spoken turns here, and gets the reply text back.
// Each turn joins the owner's private-chat queue as a "microphone" message, so it is ordered with typed messages
// and keeps every voice rule respond() already has: no approvals, no sending tools, no admin changes. The reply
// also lands in the owner's WhatsApp chat as usual, which is where any draft preview and its typed yes live.
// Off unless INKLING_LIVE_SECRET is set. Listens only on loopback or a Tailscale address, never the public server.
import http from "node:http";
import OpenAI from "openai";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { config } from "./config.js";
import { geminiLoad } from "./gemini.js";
import { responses, backgroundTuned, hedgedStream, plainStream, localFirst, localOn, type ResponseParams, type ResponseStream } from "./ai.js";
import { localFits } from "./voice-context.js";
import { log } from "./log.js";
import { appendFile } from "node:fs/promises";
import path from "node:path";

export type LiveDeps = {
  /** WhatsApp connected and no handover in progress. */
  available: () => boolean;
  /** Queue the owner's turn under this message id; false when there is no owner. */
  submit: (id: string, text: string) => boolean;
  /** Take a turn out of the queue if it has not started; true when it was removed. */
  withdraw: (id: string) => boolean;
  /** Start the conversation-only first step of the owner's turn for these words, outside the queue (a draft). */
  draft: (text: string, signal: AbortSignal) => Draft | undefined;
  /** Save a turn the frontend already answered with a saved reply to the owner's history; false with no owner. */
  record: (text: string, reply: string) => boolean;
  /** Have the local model read the owner's next voice prompt now (the app just opened), with the words heard so far
   * when the person is still talking; false with no owner. */
  warm: (said?: string) => boolean;
};
export type Draft = { key: string; response: Promise<OpenAI.Responses.Response> };

type Line = { who: "person" | "ellie"; text: string };

/** "direct" mode: one plain model call with the conversation so far, outside Ellie's queue. No tools, no memory,
 * nothing saved and nothing sent to WhatsApp, so it cannot act for anyone: it can only talk. `onText` gets the reply
 * as it is written, so a voice frontend can speak the first sentence before the rest exists. */
export async function directReply(text: string, history: Line[], signal: AbortSignal, onText?: (delta: string) => void,
  // Set to which provider answered: "main", "fallback", or "fallback (main cooling down)".
  info: { provider?: string } = {}): Promise<string> {
  const params = {
    model: config.liveModel ?? config.model, store: false, max_output_tokens: 2000,
    // Spoken replies want the first word fast: Gemini thinks least at "minimal".
    ...(config.provider === "gemini" ? { reasoning: { effort: "minimal" as const } } : backgroundTuned()),
    instructions: `You are ${config.name}, a friendly voice assistant in a spoken conversation, running in a phone app: `
      + "the phone hears the person with on-device speech recognition and speaks your replies with an on-device voice. "
      + "Speak in plain English sentences: no lists, markdown, links or emoji. Keep replies to one to three short sentences, "
      + "unless the person asks for something long, such as counting, a story or a full list: then say all of it, never "
      + "\"and so on\". The person's words are a speech transcript and may have misheard words; guess the likely meaning. "
      + "You have no tools and cannot do things for the person; say so if asked.",
    input: [...history, { who: "person" as const, text }].map(l => ({ role: l.who === "person" ? "user" as const : "assistant" as const, content: l.text })),
  };
  if (!onText) {
    const res = await responses().create(params, { signal, timeout: 60_000 });
    return res.output_text.trim() || "Sorry, I lost my words there.";
  }
  const main = (s: AbortSignal) => responses().stream(params, { signal: s });
  info.provider = "main";
  // Direct turns have no tools, so the local model (INKLING_LIVE_LOCAL_*) takes them first, except sums.
  const stream = localOn() && localFits(text)
    ? (info.provider = "local", localFirst(params, main, signal, i => { info.provider = i ? "main (local slow)" : "local"; }))
    : !fallbackOn()
    ? config.liveHedgeMs > 0 ? hedgedStream(main, config.liveHedgeMs, signal) : main(signal)
    : Date.now() < mainCoolUntil
      ? (info.provider = "fallback (main cooling down)", fallbackStream(params, signal))
      : hedgedStream(main, config.liveFallbackAfterMs, signal, {
        second: s => fallbackStream(params, s),
        retryOn: err => { coolOn(err); return retryable(err); },
        won: i => { info.provider = i ? "fallback" : "main"; },
      });
  stream.onText?.(e => onText(e.delta));
  const res = await stream.finalResponse();
  return res.output_text.trim() || "Sorry, I lost my words there.";
}

// The voice app's second provider (INKLING_LIVE_FALLBACK_*), for direct turns only: they have no tools, so a
// different model can answer them safely. It gets a plain request: no provider extras, nothing stored.
let fallbackClient: OpenAI | undefined;
let mainCoolUntil = 0;
const fallbackOn = () => Boolean(config.liveFallbackUrl && config.liveFallbackModel);
function fallbackStream(params: ResponseParams, signal: AbortSignal): ResponseStream {
  fallbackClient ??= new OpenAI({ baseURL: config.liveFallbackUrl, apiKey: process.env.INKLING_LIVE_FALLBACK_API_KEY || "none", maxRetries: 0, timeout: 30_000 });
  return plainStream(fallbackClient, {
    model: config.liveFallbackModel!, instructions: params.instructions, input: params.input, max_output_tokens: params.max_output_tokens,
    ...(config.liveFallbackEffort && { reasoning: { effort: config.liveFallbackEffort } }),
  }, { signal });
}
const status = (err: unknown) => err && typeof err === "object" && "status" in err && typeof err.status === "number" ? err.status : undefined;
/** Rate limits, server errors and lost connections go to the fallback; a refused request (400) would fail there too. */
const retryable = (err: unknown) => { const s = status(err); return s === undefined || s === 429 || s >= 500; };
/** After a rate limit, skip the main provider for as long as it asks ("retry in 45.06s"), or a minute. */
function coolOn(err: unknown): void {
  if (status(err) !== 429) return;
  const said = /retry in ([\d.]+)\s*s/i.exec(err instanceof Error ? err.message : "")?.[1];
  const ms = Math.min(said ? Number(said) * 1000 : 60_000, 600_000);
  mainCoolUntil = Date.now() + ms;
  log.warn({ coolMs: Math.round(ms) }, "live main provider rate limited; using the fallback");
}

const parseHistory = (h: unknown): Line[] | undefined => {
  if (h === undefined) return [];
  if (!Array.isArray(h) || h.length > 40) return undefined;
  const ok = h.every(l => l && (l.who === "person" || l.who === "ellie") && typeof l.text === "string" && l.text.length <= 2000);
  return ok ? h.map(l => ({ who: l.who, text: l.text })) : undefined;
};

type Waiter = { resolve: (reply: string) => void; reject: (error: Error) => void };
const waiting = new Map<string, Waiter>();

// Per-stage times of each turn, in ms from when the request arrived, logged once per turn under the frontend's
// requestId so the phone's diag.log and this log join. Names and times only, never the words.
// firstToken: the model's first words; firstText: the first words sent to the phone (a clause or sentence);
// error: why a failed turn failed (the provider's message, never the person's words).
type Timing = { requestId: string; mode: string; at: number; started?: number; firstToken?: number; firstText?: number; steps?: string[]; error?: string; provider?: string };
const timings = new Map<string, Timing>();
const since = (t: Timing) => Date.now() - t.at;
function logTiming(t: Timing, outcome: "replied" | "failed" | "abandoned" | "timeout" | "held" | "failed, said so") {
  // Also kept in the data folder: the journal can be memory-only and a reboot lost a whole conversation's timings.
  const row = { requestId: t.requestId, mode: t.mode, outcome, arrivedAt: new Date(t.at).toISOString(), queuedMs: t.started, firstTokenMs: t.firstToken, firstTextMs: t.firstText, totalMs: since(t), steps: t.steps, error: t.error, provider: t.provider };
  void appendFile(path.join(config.dataDir, "live-timing.jsonl"), JSON.stringify(row) + "\n", { mode: 0o600 }).catch(() => {});
  log.info({ requestId: t.requestId, mode: t.mode, outcome, arrivedAt: new Date(t.at).toISOString(), queuedMs: t.started,
    firstTokenMs: t.firstToken, firstTextMs: t.firstText, totalMs: since(t), provider: t.provider }, "live turn timing");
}
// A spoken status while a tool runs, so the voice app is not silent: it names what has started, never a result.
const statuses = new Map<string, { said: Set<string>; send: (line: unknown) => void; opener: string; streamed: boolean }>();
const STATUS: [RegExp, string][] = [
  // Each line names the tool's own action: a calendar question once spoke "Sorting out the reminder." because the
  // model looked at reminders first.
  [/^calendar_(add|update|invite)/, "Putting that in your calendar."], [/^calendar/, "Checking your calendar."],
  [/^set_reminder/, "Setting that reminder."], [/^cancel_reminder/, "Cancelling that reminder."], [/reminder/, "Checking your reminders."],
  [/mail|gmail/, "Checking your email."],
  [/^(web_search|search|browse|open_link|recommend|watch)/, "Looking that up."], [/^(recall|memory)/, "Let me think back."],
  [/^(drive|docs|sheets|tasks)/, "Checking your documents."], [/^(list|lists)_/, "Checking your lists."],
];
const SILENT = new Set(["voice_more_tools", "remember", "forget"]);
/** Called by the agent when a tool starts in a turn; speaks at most two different status lines per turn. */
export function liveStatus(id: string | undefined, tool: string): void {
  const s = id ? statuses.get(id) : undefined;
  if (!s || SILENT.has(tool) || s.said.size >= 2) return;
  const line = STATUS.find(([re]) => re.test(tool))?.[1] ?? "One moment.";
  if (s.said.has(line)) return;
  s.said.add(line);
  s.send({ status: line });
}

/** Called by the agent with each finished sentence of a reply's conversation-only step, which the phone speaks at
 * once. The final {reply} still follows; the phone speaks only what it has not said. */
export function liveDelta(id: string | undefined, sentence: string): void {
  const s = id ? statuses.get(id) : undefined;
  if (!s) return;
  const text = s.streamed ? sentence : afterOpener(sentence, s.opener);
  s.streamed = true;
  const t = timings.get(id!);
  if (t && t.firstText === undefined) t.firstText = since(t);
  if (text) s.send({ delta: text });
}

// Drafts the phone started while the person was still talking: kept 30 s, handed to the turn that names them.
const DRAFT_MS = 30_000;
const drafts = new Map<string, { said: string; draft: Draft; at: number }>();
const attached = new Map<string, Draft>();
/** The draft handed to this queued turn, if any; taken once. respond() still checks it matches its own context. */
export function liveDraft(id: string | undefined): Draft | undefined {
  const d = id ? attached.get(id) : undefined;
  if (d) attached.delete(id!);
  return d;
}

/** What the turn says to Ellie: the person's words with the frontend's notes (an opener already said, what was heard
 * of an interrupted reply). Drafts and turns build it the same way, so a draft's words match its turn's. */
function spoken(text: string, opener: string, heard: string | undefined): string {
  const body = opener
    ? `(You already began your spoken reply out loud with: "${opener}". Start your reply with exactly those words and carry on from them, so the whole reply reads as one natural sentence that fits what they said; never contradict them. The words already said are cut off before your reply is spoken.) ${text.trim()}`
    : text.trim();
  return heard !== undefined
    ? `(They interrupted your last spoken reply${heard ? `; they heard only: "${heard.replaceAll('"', "'")}"` : " before you said anything"}. Stop and answer what they say now.) ${body}`
    : body;
}

/** This turn's times so far, sent to the phone with the reply: the phone takes them from its own times for the same
 * request to see how long the network and the Pi took, with no shared clock. Durations only, never words. */
function timingOf(t: Timing) {
  return { queuedMs: t.started, firstTokenMs: t.firstToken, firstTextMs: t.firstText, totalMs: since(t), provider: t.provider };
}

/** Called by the agent with the first text the model streams in a live turn's conversation-only step. */
export function liveFirstToken(id: string | undefined): void {
  const t = id ? timings.get(id) : undefined;
  if (t && t.firstToken === undefined) t.firstToken = since(t);
}

/** Called by the agent after each model step of a live turn ("conversation 1840ms"), kept with the turn's timing:
 * the Pi's journal is not kept, and a slow turn needs to say which step was slow. */
export function liveStep(id: string | undefined, step: string): void {
  const t = id ? timings.get(id) : undefined;
  if (t) (t.steps ??= []).push(step);
}

// Aborted when the frontend withdraws a turn that already started (the person kept talking): the agent stops its
// conversation-only step, which has no tools, rather than finish an answer nobody waits for and hold up the next one.
const aborts = new Map<string, AbortController>();
export const liveSignal = (id: string | undefined) => id ? aborts.get(id)?.signal : undefined;

/** Called by the queue when a live turn's model work starts, so queue wait and answer time are told apart. */
export function liveStarted(id: string | null | undefined): void {
  const t = id ? timings.get(id) : undefined;
  if (t && t.started === undefined) t.started = since(t);
}

export const liveTurnsEnabled = () => !!config.liveSecret;
const active = new Set<string>();
// A fresh id per attempt: the queue ignores ids it has seen, so a retry of the same requestId must not reuse one.
const messageId = () => `INKLIVE${randomUUID().replaceAll("-", "").toUpperCase()}`;

/** Called by the queue when a live turn has its answer (or failed). Ignores ids nobody waits for. */
/** What the phone says when a turn is still running after INKLING_LIVE_HOLD_MS. The turn carries on, and its
 * answer reaches the owner's WhatsApp as usual, so this is true. */
const HOLD_LINE = "This is taking a while. I'll send the answer to your WhatsApp.";
const HELD = "held: still running";

export function settleLive(id: string | null | undefined, reply: string, failed = false, error?: string): void {
  const t = id ? timings.get(id) : undefined;
  if (t) {
    timings.delete(id!);
    if (failed || error) t.error = (error ?? reply).slice(0, 200);
    logTiming(t, failed ? (reply.startsWith("No reply within") ? "timeout" : "failed") : error ? (error === HELD ? "held" : "failed, said so") : "replied");
  }
  const w = id ? waiting.get(id) : undefined;
  if (!w) return;
  waiting.delete(id!);
  if (failed) w.reject(new Error(reply));
  else w.resolve(reply);
}

/** Loopback, or Tailscale's ranges (100.64.0.0/10, fd7a:115c:a1e0::/48). Never a wildcard or a public address. */
export function privateAddress(address: string): boolean {
  const a = address.replace(/^::ffff:/, "");
  if (a === "::1" || a.startsWith("127.")) return true;
  if (isIP(a) === 4) {
    const [x, y] = a.split(".").map(Number);
    return x === 100 && y >= 64 && y <= 127;
  }
  return isIP(a) === 6 && a.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

/** Compares digests, so the check takes the same time whatever the guess and whatever its length. */
export function authorized(header: string | undefined, secret: string): boolean {
  const given = createHash("sha256").update(header?.replace(/^Bearer /, "") ?? "").digest();
  return timingSafeEqual(given, createHash("sha256").update(secret).digest()) && !!header?.startsWith("Bearer ");
}

/** The reply without the opener, if the model repeated it anyway. */
/**
 * A spoken reply without the thinking sounds the model put in front ("Hmm... okay,", "Oh, um,"): the phone says its
 * own opener, and Kokoro turns a lone "Hmm..." into noise ("Ah, shoot", "Huh?" in the 17:54 call, 2026-12-05).
 * "Okay", "so", "well" and "right" count only with a comma or dots after them, since they can start real sentences.
 */
export function withoutFillers(text: string): string {
  const filler = /^\s*(?:(?:h?mm+|hm+|u+m+|u+h+|uhm+|e+rm*|a+h+|o+h+)\b[\s,.…!?-]*|(?:okay|ok|so|well|right|alright|yeah)\s*(?:,|\.{2,}|…)\s*)/i;
  let out = text;
  for (let i = 0; i < 6; i++) { const next = out.replace(filler, ""); if (next === out) break; out = next; }
  out = out.replace(/\.{3}|…/g, ",").replace(/,\s*,/g, ",");
  out = out.trim();
  return out === text || !/\p{L}/u.test(out) ? text : out.charAt(0).toUpperCase() + out.slice(1);
}

export function afterOpener(reply: string, opener: string): string {
  if (!opener) return withoutFillers(reply);
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const want = words(opener);
  const re = /[\p{L}\p{N}']+/gu;
  let m: RegExpExecArray | null, i = 0, end = 0;
  while (i < want.length && (m = re.exec(reply)) && m[0].toLowerCase() === want[i]) { i++; end = m.index + m[0].length; }
  return withoutFillers(i === want.length ? reply.slice(end).replace(/^[\s,.;:!?-]+/u, "") : reply);
}

export function liveServer(deps: LiveDeps, secret: string, timeoutMs: number): http.Server {
  const send = (res: http.ServerResponse, status: number, data: unknown) => {
    if (!res.headersSent) res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
  };
  return http.createServer(async (req, res) => {
    if (!privateAddress(req.socket.remoteAddress ?? "")) return send(res, 403, { error: "forbidden" });
    if (req.method !== "POST" || (req.url !== "/v1/turn" && req.url !== "/v1/draft" && req.url !== "/v1/warm")) return send(res, 404, { error: "not found" });
    if (!authorized(req.headers.authorization, secret)) return send(res, 401, { error: "unauthorized" });
    const arrived = Date.now();
    let body: { requestId?: unknown; text?: unknown; mode?: unknown; history?: unknown; stream?: unknown; heard?: unknown; opener?: unknown;
      draftId?: unknown; spoken?: unknown };
    try {
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 64_000) throw new Error();
      }
      body = JSON.parse(raw);
    } catch {
      return send(res, 400, { error: "expected JSON {requestId, text} under 64 KB" });
    }
    // Sent when voice mode opens, before the greeting: the prompt may have changed since the last call (new WhatsApp
    // history, notes), and re-reading it took 10 s on 2026-12-08, while the first question waited behind it. While the
    // person talks, the phone sends the words heard so far ({text, heard}), worded as their turn will word them.
    if (req.url === "/v1/warm") {
      const words = typeof body.text === "string" ? body.text.trim().slice(0, 4000) : "";
      const heard = typeof body.heard === "string" ? body.heard.trim().slice(0, 1000) : undefined;
      return send(res, 200, { warmed: deps.warm(words ? spoken(words, "", heard) : undefined) });
    }
    const { requestId } = body;
    // The frontend may already have said the first words of the reply (an opener, so the person hears something at
    // once): the model starts its reply with the same words, so the rest follows on from them, and they are cut off.
    const opener = typeof body.opener === "string" ? body.opener.replace(/[()"\n]/g, "").trim().slice(0, 120) : "";
    const text = typeof body.text === "string" && opener ? spoken(body.text, opener, undefined) : body.text;
    if (typeof requestId !== "string" || !/^[\w@.:-]{1,120}$/.test(requestId) || typeof text !== "string" || !text.trim() || text.length > 4000) {
      return send(res, 400, { error: "requestId (1-120 of letters, digits, _@.:-) and text (1-4000 characters) are required" });
    }
    // The frontend says how much of the last spoken reply was heard before the person cut in, so Ellie knows she
    // was stopped and what they missed. Her own words, from the owner's authenticated app.
    const heard = typeof body.heard === "string" ? body.heard.trim().slice(0, 1000) : undefined;
    const said = spoken(body.text as string, opener, heard);
    if (req.url === "/v1/draft") {
      // A speculative first step for words the person may not have finished (requestId is the draft's id). It runs
      // outside the queue, writes nothing, and stops when the frontend goes away before it is used.
      if (!deps.available()) return send(res, 503, { error: "Ellie's WhatsApp is not connected right now" });
      // A draft is optional: skip it when Gemini is near its per-minute limit, so the real turn still gets through.
      if (config.provider === "gemini") {
        const load = geminiLoad();
        if (load.cooling || load.lastMinute >= config.liveDraftMaxPerMinute) {
          log.info(load, "live draft skipped: rate budget");
          return send(res, 200, { drafted: false });
        }
      }
      const now = Date.now();
      for (const [k, d] of drafts) if (now - d.at > DRAFT_MS) drafts.delete(k);
      if (drafts.has(requestId)) return send(res, 409, { error: "this draft id is in use" });
      const stop = new AbortController();
      const draft = deps.draft(said, stop.signal);
      if (!draft) return send(res, 200, { drafted: false });
      drafts.set(requestId, { said, draft, at: now });
      let claimed = false, finished = false;
      res.on("close", () => {
        claimed = !drafts.has(requestId);
        if (!finished && !claimed) { stop.abort(); drafts.delete(requestId); }
      });
      const ok = await draft.response.then(() => true, () => false);
      finished = true;
      log.info({ ok, ms: Date.now() - now }, "live draft finished");
      return send(res, 200, { drafted: ok });
    }
    if (typeof body.spoken === "string" && body.spoken.trim()) {
      // The frontend already answered with a saved reply (a greeting, thanks); keep the turn in the history.
      const reply = body.spoken.trim().slice(0, 1000);
      if (!deps.record(said, reply)) return send(res, 503, { error: "no owner is configured" });
      log.info({ requestId }, "live saved reply recorded");
      return send(res, 200, { reply });
    }
    if (body.mode === "direct") {
      const history = parseHistory(body.history);
      if (!history) return send(res, 400, { error: "history must be up to 40 of {who: person|ellie, text}" });
      const t: Timing = { requestId, mode: "direct", at: arrived, started: Date.now() - arrived };
      let outcome: "replied" | "failed" | "abandoned" = "abandoned";
      const stop = new AbortController();
      res.on("close", () => { stop.abort(); logTiming(t, outcome); });
      // Direct turns send each delta as it comes, so the model's first words and the phone's first words are one moment.
      const firstText = () => { if (t.firstText === undefined) t.firstText = t.firstToken = since(t); };
      const info: { provider?: string } = {};
      if (body.stream === true) {
        // Newline-delimited JSON: {"delta"} as the reply is written, then {"reply"} or {"error"} last.
        res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
        const line = (o: unknown) => { if (!res.writableEnded) res.write(JSON.stringify(o) + "\n"); };
        try {
          const reply = afterOpener(await directReply(text.trim(), history, stop.signal, delta => { firstText(); line({ delta }); }, info), opener);
          t.provider = info.provider;
          line({ reply, timing: timingOf(t) });
          outcome = "replied";
        } catch (err) {
          if (stop.signal.aborted) return;
          outcome = "failed";
          t.provider = info.provider;
          t.error = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
          log.warn({ err }, "direct live turn failed");
          line({ timing: timingOf(t) });
          line({ error: `Gemini failed: ${err instanceof Error ? err.message : String(err)}` });
        }
        return res.end();
      }
      try {
        const reply = afterOpener(await directReply(text.trim(), history, stop.signal, undefined, info), opener);
        t.provider = info.provider;
        outcome = "replied";
        return send(res, 200, { reply });
      } catch (err) {
        if (stop.signal.aborted) return;
        outcome = "failed";
        log.warn({ err }, "direct live turn failed");
        return send(res, 502, { error: `Gemini failed: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    if (body.mode !== undefined && body.mode !== "ellie") return send(res, 400, { error: "mode must be ellie or direct" });
    if (!deps.available()) return send(res, 503, { error: "Ellie's WhatsApp is not connected right now" });
    if (active.has(requestId)) return send(res, 409, { error: "this requestId is already waiting for a reply" });
    const id = messageId();
    const timing: Timing = { requestId, mode: "ellie", at: arrived };
    timings.set(id, timing);
    const abort = new AbortController();
    aborts.set(id, abort);
    const reply = new Promise<string>((resolve, reject) => waiting.set(id, { resolve, reject }));
    // A draft for these exact words goes with the turn; respond() uses it only if the context still matches.
    const named = typeof body.draftId === "string" ? drafts.get(body.draftId) : undefined;
    if (named) drafts.delete(body.draftId as string);
    if (named && named.said === said && Date.now() - named.at <= DRAFT_MS) attached.set(id, named.draft);
    log.info({ requestId, draft: typeof body.draftId === "string" ? named ? named.said === said ? "same words" : "different words" : "gone" : "none" }, "live turn");
    if (!deps.submit(id, said)) {
      attached.delete(id);
      aborts.delete(id);
      waiting.delete(id);
      timings.delete(id);
      return send(res, 503, { error: "no owner is configured" });
    }
    active.add(requestId);
    let done = false;
    // The frontend cancels or revises by closing the request. A turn that has not started is withdrawn; one already
    // running finishes, and its reply still reaches WhatsApp, but nobody here waits for it.
    res.on("close", () => {
      active.delete(requestId);
      if (done) return;
      waiting.delete(id);
      const t = timings.get(id);
      if (t) { timings.delete(id); logTiming(t, "abandoned"); }
      const withdrawn = deps.withdraw(id);
      abort.abort();
      aborts.delete(id);
      log.info({ withdrawn }, "live turn abandoned by the frontend");
    });
    const timer = setTimeout(() => settleLive(id, `No reply within ${Math.round(timeoutMs / 1000)} s`, true), timeoutMs);
    // Every turn says something within about 10 s: a slow model or a queue behind a slow turn gets the holding line.
    const hold = config.liveHoldMs > 0 ? setTimeout(() => settleLive(id, HOLD_LINE, false, HELD), config.liveHoldMs) : undefined;
    // Streamed: {"status"} lines while tools run, then {"reply"} or {"error"}.
    const line = (o: unknown) => { if (!res.writableEnded) res.write(JSON.stringify(o) + "\n"); };
    if (body.stream === true) {
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      statuses.set(id, { said: new Set(), send: line, opener, streamed: false });
    }
    try {
      const text = afterOpener(await reply, opener);
      done = true;
      if (body.stream === true) { line({ reply: text, timing: timingOf(timing) }); res.end(); } else send(res, 200, { reply: text });
    } catch (err) {
      done = true;
      const message = err instanceof Error ? err.message : String(err);
      if (body.stream === true) { line({ error: message }); res.end(); }
      else send(res, message.startsWith("No reply within") ? 504 : 502, { error: message });
    } finally {
      statuses.delete(id);
      attached.delete(id);
      aborts.delete(id);
      clearTimeout(timer);
      clearTimeout(hold);
      active.delete(requestId);
    }
  });
}

export function startLiveTurns(deps: LiveDeps): void {
  if (!config.liveSecret) return;
  if (config.liveSecret.length < 32) return log.error("INKLING_LIVE_SECRET must be at least 32 characters; live turns are off");
  if (!privateAddress(config.liveHost)) return log.error("INKLING_LIVE_HOST must be loopback or a Tailscale address; live turns are off");
  const server = liveServer(deps, config.liveSecret, config.liveTimeoutMs);
  // Node closes an idle connection after 5 s, and turns come further apart: keep the phone's connection for two
  // minutes so a turn doesn't wait for a new one over Tailscale (10-120 ms from the Mac, 2026-12-06).
  server.keepAliveTimeout = 120_000;
  // After a reboot the service can start before Tailscale has its address (2026-12-06 04:54: the phone got
  // "can't reach Ellie" for hours): keep trying every 10 s until the address exists.
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EADDRNOTAVAIL") return log.error({ err }, "live turns could not start");
    log.warn(`${config.liveHost} isn't up yet; live turns will try again in 10 s`);
    setTimeout(listen, 10_000);
  });
  const listen = () => server.listen(config.livePort, config.liveHost, () => log.info(`live turns listening on ${config.liveHost}:${config.livePort}`));
  listen();
}
