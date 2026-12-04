// Ellie Live: a voice frontend on the owner's own devices sends spoken turns here, and gets the reply text back.
// Each turn joins the owner's private-chat queue as a "microphone" message, so it is ordered with typed messages
// and keeps every voice rule respond() already has: no approvals, no sending tools, no admin changes. The reply
// also lands in the owner's WhatsApp chat as usual, which is where any draft preview and its typed yes live.
// Off unless INKLING_LIVE_SECRET is set. Listens only on loopback or a Tailscale address, never the public server.
import http from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { config } from "./config.js";
import { responses, backgroundTuned } from "./ai.js";
import { log } from "./log.js";

export type LiveDeps = {
  /** WhatsApp connected and no handover in progress. */
  available: () => boolean;
  /** Queue the owner's turn under this message id; false when there is no owner. */
  submit: (id: string, text: string) => boolean;
  /** Take a turn out of the queue if it has not started; true when it was removed. */
  withdraw: (id: string) => boolean;
};

type Line = { who: "person" | "ellie"; text: string };

/** "direct" mode: one plain model call with the conversation so far, outside Ellie's queue. No tools, no memory,
 * nothing saved and nothing sent to WhatsApp, so it cannot act for anyone: it can only talk. `onText` gets the reply
 * as it is written, so a voice frontend can speak the first sentence before the rest exists. */
export async function directReply(text: string, history: Line[], signal: AbortSignal, onText?: (delta: string) => void): Promise<string> {
  const params = {
    model: config.model, store: false, max_output_tokens: 2000,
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
  const stream = responses().stream(params, { signal });
  stream.onText?.(e => onText(e.delta));
  const res = await stream.finalResponse();
  return res.output_text.trim() || "Sorry, I lost my words there.";
}

const parseHistory = (h: unknown): Line[] | undefined => {
  if (h === undefined) return [];
  if (!Array.isArray(h) || h.length > 40) return undefined;
  const ok = h.every(l => l && (l.who === "person" || l.who === "ellie") && typeof l.text === "string" && l.text.length <= 2000);
  return ok ? h.map(l => ({ who: l.who, text: l.text })) : undefined;
};

type Waiter = { resolve: (reply: string) => void; reject: (error: Error) => void };
const waiting = new Map<string, Waiter>();

export const liveTurnsEnabled = () => !!config.liveSecret;
const active = new Set<string>();
// A fresh id per attempt: the queue ignores ids it has seen, so a retry of the same requestId must not reuse one.
const messageId = () => `INKLIVE${randomUUID().replaceAll("-", "").toUpperCase()}`;

/** Called by the queue when a live turn has its answer (or failed). Ignores ids nobody waits for. */
export function settleLive(id: string | null | undefined, reply: string, failed = false): void {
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

export function liveServer(deps: LiveDeps, secret: string, timeoutMs: number): http.Server {
  const send = (res: http.ServerResponse, status: number, data: unknown) => {
    if (!res.headersSent) res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
  };
  return http.createServer(async (req, res) => {
    if (!privateAddress(req.socket.remoteAddress ?? "")) return send(res, 403, { error: "forbidden" });
    if (req.method !== "POST" || req.url !== "/v1/turn") return send(res, 404, { error: "not found" });
    if (!authorized(req.headers.authorization, secret)) return send(res, 401, { error: "unauthorized" });
    let body: { requestId?: unknown; text?: unknown; mode?: unknown; history?: unknown; stream?: unknown };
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
    const { requestId, text } = body;
    if (typeof requestId !== "string" || !/^[\w@.:-]{1,120}$/.test(requestId) || typeof text !== "string" || !text.trim() || text.length > 4000) {
      return send(res, 400, { error: "requestId (1-120 of letters, digits, _@.:-) and text (1-4000 characters) are required" });
    }
    if (body.mode === "direct") {
      const history = parseHistory(body.history);
      if (!history) return send(res, 400, { error: "history must be up to 40 of {who: person|ellie, text}" });
      const stop = new AbortController();
      res.on("close", () => stop.abort());
      if (body.stream === true) {
        // Newline-delimited JSON: {"delta"} as the reply is written, then {"reply"} or {"error"} last.
        res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
        const line = (o: unknown) => { if (!res.writableEnded) res.write(JSON.stringify(o) + "\n"); };
        try {
          line({ reply: await directReply(text.trim(), history, stop.signal, delta => line({ delta })) });
        } catch (err) {
          if (stop.signal.aborted) return;
          log.warn({ err }, "direct live turn failed");
          line({ error: `Gemini failed: ${err instanceof Error ? err.message : String(err)}` });
        }
        return res.end();
      }
      try {
        return send(res, 200, { reply: await directReply(text.trim(), history, stop.signal) });
      } catch (err) {
        if (stop.signal.aborted) return;
        log.warn({ err }, "direct live turn failed");
        return send(res, 502, { error: `Gemini failed: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    if (body.mode !== undefined && body.mode !== "ellie") return send(res, 400, { error: "mode must be ellie or direct" });
    if (!deps.available()) return send(res, 503, { error: "Ellie's WhatsApp is not connected right now" });
    if (active.has(requestId)) return send(res, 409, { error: "this requestId is already waiting for a reply" });
    const id = messageId();
    const reply = new Promise<string>((resolve, reject) => waiting.set(id, { resolve, reject }));
    if (!deps.submit(id, text.trim())) {
      waiting.delete(id);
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
      const withdrawn = deps.withdraw(id);
      log.info({ withdrawn }, "live turn abandoned by the frontend");
    });
    const timer = setTimeout(() => settleLive(id, `No reply within ${Math.round(timeoutMs / 1000)} s`, true), timeoutMs);
    try {
      const text = await reply;
      done = true;
      send(res, 200, { reply: text });
    } catch (err) {
      done = true;
      const message = err instanceof Error ? err.message : String(err);
      send(res, message.startsWith("No reply within") ? 504 : 502, { error: message });
    } finally {
      clearTimeout(timer);
      active.delete(requestId);
    }
  });
}

export function startLiveTurns(deps: LiveDeps): void {
  if (!config.liveSecret) return;
  if (config.liveSecret.length < 32) return log.error("INKLING_LIVE_SECRET must be at least 32 characters; live turns are off");
  if (!privateAddress(config.liveHost)) return log.error("INKLING_LIVE_HOST must be loopback or a Tailscale address; live turns are off");
  liveServer(deps, config.liveSecret, config.liveTimeoutMs)
    .listen(config.livePort, config.liveHost, () => log.info(`live turns listening on ${config.liveHost}:${config.livePort}`))
    .on("error", (err) => log.error({ err }, "live turns could not start"));
}
