import { createServer, type IncomingMessage } from "node:http";
import { createServer as createControlServer, type Socket } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { Calling, type CallAttempt } from "./calling.js";
import { type PhoneModel, type PhoneTurn } from "./calling-conversation.js";
import { callDialogue, type CallDialogue } from "./calling-dialogue.js";
import { attachLocalCall } from "./calling-media.js";
import { transcribeCall, synthesizeCall } from "./calling-speech.js";
import { TwilioCalls } from "./calling-twilio.js";
import { callCommand } from "./calling-types.js";

export function callingControl(calls: Calling) {
  const sockets = new Set<Socket>();
  const server = createControlServer(socket => {
    if (sockets.size >= 16) { socket.destroy(); return; }
    sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => {});
    socket.setTimeout(25000, () => socket.destroy());
    let buffer = "", handled = false;
    socket.on("data", data => {
      if (handled) return; buffer += data.toString();
      if (buffer.length > 16000) { socket.destroy(); return; }
      const end = buffer.indexOf("\n"); if (end < 0) return; handled = true;
      const run = async () => {
        const input = callCommand.safeParse(JSON.parse(buffer.slice(0, end)));
        if (!input.success) return { ok: false, text: "Invalid calling request." };
        return calls.handle(input.data);
      };
      void run().catch(error => ({ ok: false, text: error instanceof SyntaxError ? "Invalid calling request."
        : error instanceof Error ? error.message.slice(0, 1000) : "Calling request failed; check status before repeating it." }))
        .then(reply => { if (!socket.destroyed) socket.end(JSON.stringify(reply) + "\n"); });
    });
  });
  return { server, close: () => { for (const socket of sockets) socket.destroy(); server.close(); } };
}

const setupSchema = z.object({ type: z.literal("setup"), sessionId: z.string().min(1).max(100), accountSid: z.string(), callSid: z.string(), from: z.string(), to: z.string(),
  direction: z.literal("outbound-api"), customParameters: z.object({ attempt: z.string() }) });
const messageSchema = z.discriminatedUnion("type", [
  setupSchema,
  z.object({ type: z.literal("prompt"), voicePrompt: z.string().max(5000), last: z.boolean() }),
  z.object({ type: z.literal("interrupt"), utteranceUntilInterrupt: z.string().max(1200).default("") }),
  z.object({ type: z.literal("error"), description: z.string().max(5000).optional(), code: z.union([z.string(), z.number()]).optional() }),
  z.object({ type: z.literal("dtmf"), digit: z.string().max(5) }),
  z.object({ type: z.literal("info") }),
]);
const carrierStatus = z.enum(["queued", "initiated", "ringing", "in-progress", "completed", "busy", "failed", "no-answer", "canceled"]);
async function form(req: IncomingMessage): Promise<Record<string, string>> {
  if (!req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) throw new Error("Wrong content type");
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 16000) throw new Error("Request too large"); chunks.push(Buffer.from(chunk)); }
  const fields = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  if (new Set(fields.keys()).size !== [...fields.keys()].length || fields.has("__proto__") || fields.has("constructor")) throw new Error("Duplicate or invalid form fields");
  return Object.fromEntries(fields);
}

export function callingServer(calls: Calling, transport: TwilioCalls, model?: PhoneModel) {
  const streams = new Map<string, WebSocket>();
  const server = createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (req.method === "GET" && req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }).end('{"ready":true}'); return; }
    const match = /^\/calls\/([A-Za-z0-9_-]{32})\/(voice|status|end)$/.exec(req.url || "");
    if (req.method !== "POST" || !match) { res.writeHead(404).end(); return; }
    try {
      const body = await form(req), signature = req.headers["x-twilio-signature"];
      if (typeof signature !== "string" || !transport.verified(signature, req.url!, body)) { res.writeHead(403).end(); return; }
      if (body.Direction !== "outbound-api") { res.writeHead(403).end(); return; }
      const attempt = calls.attempt(match[1]); if (!attempt) { res.writeHead(404).end(); return; }
      const identity = transport.identity(body);
      const status = carrierStatus.parse(body.CallStatus);
      const sequence = body.SequenceNumber === undefined ? -1 : z.coerce.number().int().nonnegative().parse(body.SequenceNumber);
      calls.callback(match[1], identity, status, sequence);
      if (match[2] === "voice") {
        const current = calls.attempt(match[1]);
        const xml = current && current.progress.state !== "ended" && !current.cancelRequested ? transport.twiml(current) : "<Response><Hangup/></Response>";
        res.writeHead(200, { "content-type": "text/xml" }).end(xml);
      } else if (match[2] === "end") {
        res.writeHead(200, { "content-type": "text/xml" }).end("<Response><Hangup/></Response>");
      } else res.writeHead(204).end();
    } catch { res.writeHead(400).end(); }
  });
  server.requestTimeout = 10000; server.headersTimeout = 10000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16000, perMessageDeflate: false });
  server.on("upgrade", (req, socket, head) => {
    const match = /^\/calls\/([A-Za-z0-9_-]{32})\/(relay|media)$/.exec(req.url || "");
    const signature = req.headers["x-twilio-signature"];
    const attempt = match ? calls.attempt(match[1]) : undefined;
    if (!match || typeof signature !== "string" || !transport.verified(signature, req.url!, {}, true) || !attempt
      || attempt.cancelRequested || attempt.progress.state === "ended" || attempt.session || streams.has(match[1])) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
    }
    if ((match[2] === "media") !== (attempt.speech === "local")) { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      const nonce = match[1]; streams.set(nonce, ws);
      if (match[2] === "media") {
        let bound: CallAttempt | undefined, session = "";
        attachLocalCall(ws, { attempt, accountSid: calls.settings.accountSid,
          connect: (sid, stream) => { session = stream; bound = calls.connect(nonce, { accountSid: calls.settings.accountSid, from: calls.settings.from, to: attempt.to, sid }, stream); },
          dialogue: () => { if (!bound) throw new Error("Call stream is not bound"); return callDialogue(bound, session, model); },
          active: () => { const current = calls.attempt(nonce); return !!current && !current.cancelRequested && current.progress.state !== "ended"; },
          finished: summary => { streams.delete(nonce); void calls.conversationEnded(nonce, summary).catch(() => {}); },
          transcribe: transcribeCall, synthesize: synthesizeCall,
        }); return;
      }
      let conversation: CallDialogue | undefined, joined = false, finished = false, ending = false, pending = "", messageCount = 0;
      let keypad = Promise.resolve();
      let lastSpoke = Date.now(), closeAfter: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (finished) return; finished = true; clearTimeout(setupTimer); clearInterval(watchdog); clearTimeout(closeAfter);
        streams.delete(nonce); const summary = conversation?.close() ?? "The call conversation was not established.";
        if (joined) void calls.conversationEnded(nonce, summary).catch(() => {});
        ws.close();
      };
      const setupTimer = setTimeout(finish, 5000);
      const watchdog = setInterval(() => {
        const current = calls.attempt(nonce);
        if (!current || current.cancelRequested || current.progress.state === "ended" || Date.now() > attempt.startedAt + (attempt.maxSeconds + 35) * 1000 || Date.now() - lastSpoke > 45000) finish();
      }, 1000);
      ws.on("error", finish); ws.on("close", finish);
      const speak = (turn: PhoneTurn | undefined) => {
        if (!turn || finished || ending || ws.readyState !== WebSocket.OPEN) return;
        lastSpoke = Date.now();
        ws.send(JSON.stringify({ type: "text", token: turn.say, last: true, interruptible: true, preemptible: true }));
        if (turn.end) { ending = true; closeAfter = setTimeout(finish, Math.min(60000, Math.max(4000, turn.say.split(/\s+/).length * 600 + 2000))); }
      };
      ws.on("message", (raw, binary) => {
        if (finished || ending) return;
        if (binary || ++messageCount > 500 || ws.bufferedAmount > 32000) { finish(); return; }
        try {
          const message = messageSchema.parse(JSON.parse(raw.toString()));
          if (message.type === "setup") {
            if (joined || message.customParameters.attempt !== nonce) throw new Error("Duplicate or mismatched setup");
            const bound = calls.connect(nonce, { accountSid: message.accountSid, from: message.from, to: message.to, sid: message.callSid }, message.sessionId);
            joined = true; clearTimeout(setupTimer); conversation = callDialogue(bound, message.sessionId, model); return;
          }
          if (!conversation) throw new Error("Setup required");
          if (message.type === "interrupt") { conversation.interrupt(message.utteranceUntilInterrupt); return; }
          if (message.type === "error") { finish(); return; }
          if (message.type === "dtmf") {
            lastSpoke = Date.now();
            keypad = keypad.then(async () => { if (!finished) speak(await conversation?.digit(message.digit)); }).catch(finish);
            return;
          }
          if (message.type !== "prompt") return;
          lastSpoke = Date.now();
          if (!message.last) { pending = message.voicePrompt; conversation.pause(); return; }
          const text = message.voicePrompt.trim() || pending.trim(); pending = "";
          if (!text) return;
          void conversation.prompt(text).then(speak).catch(() => { if (!finished) finish(); });
        } catch { finish(); }
      });
    });
  });
  return { server, close: async () => {
    for (const ws of streams.values()) ws.close();
    wss.close(); await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}
