import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import path from "node:path";
import { z } from "zod";
import { config, getUsers } from "./config.js";
import { requestCall } from "./calling-client.js";

const identity = { actor: z.string().min(1), nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/), session: z.string().min(1).max(100) };
const commandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("health") }),
  z.object({ action: z.literal("open"), ...identity }),
  z.object({ action: z.literal("digit"), ...identity, digit: z.string().regex(/^[0-9*#]$/) }),
  z.object({ action: z.literal("turn"), ...identity, id: z.string().regex(/^[a-f0-9]{32}$/), text: z.string().trim().min(1).max(5000), warning: z.string().max(200).optional() }),
  z.object({ action: z.literal("close"), ...identity }),
]);
const replySchema = z.object({ state: z.enum(["ready", "pending", "unlocked", "rejected", "reply", "closed"]), text: z.string().max(16000).optional() });
type OwnerCommand = z.infer<typeof commandSchema>;
type OwnerReply = z.infer<typeof replySchema>;
export type OwnerPhoneTurn = { owner: string; id: string; text: string; warning?: string; signal: AbortSignal; valid: () => Promise<boolean> };
type Access = { actor: string; session: string; expires: number; phase: "pending" | "unlocked" | "failed"; hash: Buffer; digits: string; tries: number;
  active: Set<AbortController>; turns: Map<string, { signature: string; result: Promise<OwnerReply> }> };
const digest = (text: string) => createHash("sha256").update(text).digest();
const socketPath = () => { if (!config.callingSocket) throw new Error("Calling socket is not configured"); return `${config.callingSocket}.assistant`; };

export function ownerCallRequest(command: OwnerCommand, signal?: AbortSignal): Promise<OwnerReply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath()); let text = "", done = false;
    const finish = (reply?: OwnerReply) => {
      if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); socket.destroy();
      if (reply) resolve(reply); else reject(new Error("Personal call bridge unavailable"));
    };
    const abort = () => finish();
    const timer = setTimeout(abort, command.action === "turn" ? 45000 : 10000);
    socket.on("connect", () => socket.write(JSON.stringify(command) + "\n"));
    socket.on("error", abort); socket.on("end", abort);
    socket.on("data", data => {
      text += data.toString(); if (text.length > 96000) return finish();
      const newline = text.indexOf("\n"); if (newline < 0) return;
      try { finish(replySchema.parse(JSON.parse(text.slice(0, newline)))); } catch { finish(); }
    });
    signal?.addEventListener("abort", abort, { once: true }); if (signal?.aborted) abort();
  });
}

export async function startOwnerCallBridge(deps: {
  available: () => boolean; deliver: (owner: string, text: string) => Promise<void>;
  converse: (turn: OwnerPhoneTurn) => Promise<string>;
  verify?: (actor: string, nonce: string, session: string) => Promise<{ id: string } | undefined>;
  now?: () => number;
}) {
  const file = socketPath(), dir = path.dirname(file), sockets = new Set<Socket>(), access = new Map<string, Access>();
  const now = deps.now ?? Date.now;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Private call directory required");
  if (existsSync(file)) {
    if (!lstatSync(file).isSocket()) throw new Error("Call bridge path is not a socket");
    const running = await new Promise<boolean>(resolve => {
      const probe = createConnection(file);
      probe.setTimeout(500, () => { probe.destroy(); resolve(true); });
      probe.once("connect", () => { probe.destroy(); resolve(true); }); probe.once("error", () => resolve(false));
    });
    if (running) throw new Error("A personal call bridge is already running");
    unlinkSync(file);
  }
  const verify = deps.verify ?? (async (actor, nonce, session) => {
    const reply = await requestCall({ action: "session", actor, nonce, session });
    return reply.ok && reply.session?.owner === actor ? { id: reply.session.id } : undefined;
  });
  const eligible = async (actor: string, nonce: string, session: string) => {
    try {
      if (!deps.available() || !getUsers().some(u => u.id === actor && u.owner)) return;
      return await verify(actor, nonce, session);
    } catch { return; }
  };
  const revoke = (entry: Access) => { entry.phase = "failed"; entry.hash.fill(0); entry.digits = ""; for (const abort of entry.active) abort.abort(); };
  const handle = async (command: OwnerCommand, controller: AbortController): Promise<OwnerReply> => {
    if (command.action === "health") return { state: deps.available() ? "ready" : "rejected" };
    const previous = access.get(command.nonce);
    if (command.action === "close") {
      if (previous?.actor === command.actor && previous.session === command.session) { revoke(previous); access.delete(command.nonce); }
      return { state: "closed" };
    }
    if (controller.signal.aborted) return { state: "rejected" };
    const current = await eligible(command.actor, command.nonce, command.session);
    if (controller.signal.aborted) return { state: "rejected" };
    if (!current) {
      if (previous?.actor === command.actor && previous.session === command.session) revoke(previous);
      return { state: "rejected" };
    }
    if (command.action === "open") {
      if (previous) return { state: previous.actor === command.actor && previous.session === command.session ? previous.phase === "failed" ? "rejected" : previous.phase : "rejected" };
      if (access.size >= 2) return { state: "rejected" };
      const code = randomInt(0, 100000000).toString().padStart(8, "0");
      const entry: Access = { actor: command.actor, session: command.session, expires: now() + 90000, phase: "pending", hash: digest(code), digits: "", tries: 0, active: new Set(), turns: new Map() };
      access.set(command.nonce, entry);
      try {
        await deps.deliver(command.actor, `${current.id} · Private call code: ${code}\nEnter these 8 digits on the call keypad, then #. Expires in 90 seconds. This unlocks your personal Ellie conversation only; it approves no outgoing actions.`);
        if (controller.signal.aborted || !await eligible(command.actor, command.nonce, command.session)) throw new Error();
        entry.expires = now() + 90000;
        return { state: "pending" };
      } catch { revoke(entry); return { state: "rejected" }; }
    }
    const entry = previous;
    if (!entry || entry.actor !== command.actor || entry.session !== command.session || entry.phase === "failed") return { state: "rejected" };
    if (entry.phase === "pending" && now() > entry.expires) { revoke(entry); return { state: "rejected" }; }
    if (command.action === "digit") {
      if (entry.phase === "unlocked") return { state: "unlocked" };
      if (command.digit === "*") { entry.digits = ""; return { state: "pending" }; }
      if (command.digit !== "#") {
        entry.digits += command.digit;
        if (entry.digits.length <= 8) return { state: "pending" };
      }
      const matches = entry.digits.length === 8 && timingSafeEqual(digest(entry.digits), entry.hash); entry.digits = "";
      if (matches) { entry.phase = "unlocked"; entry.hash.fill(0); return { state: "unlocked" }; }
      if (++entry.tries >= 3) { revoke(entry); return { state: "rejected" }; }
      return { state: "pending" };
    }
    if (entry.phase !== "unlocked") return { state: "pending" };
    const signature = JSON.stringify([command.text, command.warning]);
    const duplicate = entry.turns.get(command.id);
    if (duplicate) return duplicate.signature === signature ? duplicate.result : { state: "rejected" };
    if (entry.turns.size >= 48 || entry.active.size) return { state: "rejected" };
    entry.active.add(controller);
    const valid = async () => {
      if (controller.signal.aborted || entry.phase !== "unlocked") return false;
      const current = await eligible(command.actor, command.nonce, command.session);
      return !!current && !controller.signal.aborted && entry.phase === "unlocked";
    };
    const result = (async (): Promise<OwnerReply> => {
      try {
        const text = await deps.converse({ owner: command.actor, id: command.id, text: command.text, warning: command.warning, signal: controller.signal, valid });
        return await valid() ? { state: "reply", text: text.slice(0, 16000) } : { state: "rejected" };
      } finally { entry.active.delete(controller); }
    })();
    entry.turns.set(command.id, { signature, result }); return result;
  };
  const server = createServer(socket => {
    if (sockets.size >= 8) { socket.destroy(); return; }
    sockets.add(socket); const controller = new AbortController(); let text = "", handled = false;
    socket.on("error", () => {}); socket.on("close", () => { controller.abort(); sockets.delete(socket); });
    socket.setTimeout(46000, () => socket.destroy());
    socket.on("data", chunk => {
      if (handled) return; text += chunk.toString(); if (text.length > 32000) { socket.destroy(); return; }
      const newline = text.indexOf("\n"); if (newline < 0) return; handled = true;
      const run = async () => handle(commandSchema.parse(JSON.parse(text.slice(0, newline))), controller);
      void run().catch((): OwnerReply => ({ state: "rejected" })).then(reply => { if (!socket.destroyed) socket.end(JSON.stringify(reply) + "\n"); });
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(file, () => { chmodSync(file, 0o600); resolve(); }); });
  let cleaning = false;
  const cleanup = setInterval(() => {
    if (cleaning) return; cleaning = true;
    void (async () => {
      for (const [nonce, entry] of access) if (entry.phase === "failed" || entry.phase === "pending" && now() > entry.expires
        || !await eligible(entry.actor, nonce, entry.session)) { revoke(entry); access.delete(nonce); }
    })().finally(() => { cleaning = false; });
  }, 5000); cleanup.unref();
  return { close: () => {
    clearInterval(cleanup); for (const entry of access.values()) revoke(entry); access.clear();
    for (const socket of sockets) socket.destroy(); server.close(); try { unlinkSync(file); } catch {}
  } };
}
