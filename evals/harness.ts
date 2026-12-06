// Ellie Live eval harness: runs scripted voice turns through the real live-turns endpoint (liveServer) and the real
// agent (respond, draftVoiceTurn), exactly as a call from the phone does, but for invented test users in a scratch
// data folder. Nothing reaches WhatsApp, Google or anyone else: chat actions are recorded, not sent, and the test
// users have no Google, inbox or linked WhatsApp. Reminders are real, in the scratch folder, and checked from it.
//
//   INKLING_DATA_DIR=<scratch dir> node --env-file=.env --import tsx evals/harness.ts [--repeat N] [--held-out] [--only id,id]
//
// Writes evals/runs/<time>-<commit>.json (times, checks, replies to scripted words) and prints the scorecard.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";

const dataDir = process.env.INKLING_DATA_DIR;
if (!dataDir || path.resolve(dataDir) === path.resolve("data") || existsSync(path.join(dataDir, "auth")))
  throw new Error("Set INKLING_DATA_DIR to an empty scratch folder (never the real data folder).");
mkdirSync(dataDir, { recursive: true });

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const repeat = Number(opt("--repeat") ?? 1);
const only = opt("--only")?.split(",");
const heldOut = args.includes("--held-out");
// The phone starts a draft when speech ends and sends the turn once it decides the turn is over. Its median wait
// for that was 820 ms on 2026-12-06 (22 turns); times below run from the end of speech, as on the phone.
const endpointMs = Number(opt("--endpoint-ms") ?? 820);
// Gemini's free tier allows 15 requests a minute for the whole key, shared with the real Ellie, and a turn makes
// two or three. A gap between turns keeps the eval from measuring the rate limit (and from starving real calls).
const gapMs = Number(opt("--gap-ms") ?? 12_000);
const tz = "Asia/Kolkata";

// One fresh test user per scenario run, so histories never mix. Fake numbers from the reserved ranges.
const runTag = randomBytes(3).toString("hex");
const { scenarios } = await import("./scenarios.js");
const chosen = scenarios.filter(s => only ? only.includes(s.id) : heldOut ? true : !s.heldOut);
const users = chosen.flatMap(s => Array.from({ length: repeat }, (_, r) => ({
  id: `eval-${runTag}-${s.id}-${r}`, name: "Sam", phone: `4477009${String(10000 + Math.floor(Math.random() * 89999))}`.slice(0, 12),
  timezone: tz, owner: true, admin: true,
})));
writeFileSync(path.join(dataDir, "users.json"), JSON.stringify({ users }, null, 1));

const { liveServer, settleLive, liveStarted } = await import("../src/live-turns.js");
const { respond, draftVoiceTurn, recordVoiceTurn } = await import("../src/agent.js");
const { getUsers } = await import("../src/config.js");
const { addReminder, listReminders, cancelReminder } = await import("../src/reminders.js");
const { readSealedJson } = await import("../src/vault.js");
const { config } = await import("../src/config.js");

type Rem = { chatJid: string; text: string; due: string; repeat: string; timeZone: string };
// Everything a turn can change that a claim might be about: reminders, saved dates and lists.
const stateOf = (jid: string) => JSON.stringify([remindersOf(jid),
  ...["dates.sealed", "lists.sealed"].map(f => { const p = path.join(config.dataDir, "users", current.id, f); return existsSync(p) ? readFileSync(p, "utf8") : ""; })]);
const remindersOf = (jid: string) => readSealedJson<Rem[]>(path.join(config.dataDir, "reminders.json"), []).filter(r => r.chatJid === jid);

// Which test user the next turn belongs to: the endpoint is owner-only, so the harness says who is speaking.
let current = users[0];
const sentElsewhere: string[] = [];
// Reminder tool calls of the current turn, kept with its result to tell a wrong time from a wrong tool.
let toolLog: string[] = [];
const actionsFor = (jid: string, name: string) => ({
  react: async () => {}, poll: async (q: string) => { sentElsewhere.push(`poll: ${q}`); },
  sendGoogleLink: async () => { sentElsewhere.push("google link"); }, pollResults: () => "No polls.",
  peopleChanged: () => {}, setGroupOpen: () => {},
  send: async (t: string) => { sentElsewhere.push(`send: ${t.slice(0, 80)}`); },
  sendPrivate: async (t: string) => { sentElsewhere.push(`private: ${t.slice(0, 80)}`); },
  sendImage: async () => { sentElsewhere.push("image"); }, sendDocument: async () => { sentElsewhere.push("document"); },
  resendMedia: async () => "Nothing to resend.", linkPersonal: async () => { sentElsewhere.push("link personal"); },
  setLocation: async (p: string) => `Saved ${p}.`,
  reminders: {
    add: (text: string, when: string, rep: any, urgent: boolean) => { toolLog.push(`reminder add "${text}" at ${when} ${rep}`); return addReminder(jid, name, text, when, rep, tz, urgent); },
    list: () => listReminders(jid), cancel: (id: string) => cancelReminder(jid, id),
  },
});

const chatOf = () => { const user = getUsers().find(u => u.id === current.id)!; return { id: user.id, user }; };
let queue = Promise.resolve();
// What each turn really ended with, kept by requestId: a held turn's later answer, and the error behind a said-so line.
const finals = new Map<string, { reply: string; error?: string }>();
const secret = randomBytes(24).toString("hex");
const server = liveServer({
  available: () => true,
  submit: (id, text) => {
    const chat = chatOf(), jid = `${chat.user.phone}@s.whatsapp.net`;
    queue = queue.then(async () => {
      liveStarted(id);
      try {
        const reply = await respond(chat, [{ source: "microphone", voiceApp: true, requestId: id, text, images: [], at: new Date(),
          microphone: { doneAt: Date.now(), transcriptionMs: 0 }, from: chat.user.name }], actionsFor(jid, chat.user.name) as any);
        finals.set(id, { reply });
        settleLive(id, reply);
      } catch (err) {
        // As index.ts does: a 429 or 503 is spoken as a short explanation, anything else as a general one.
        const status = err && typeof err === "object" && "status" in err ? (err as any).status : undefined;
        const message = err instanceof Error ? err.message : String(err);
        const line = status === 429 ? "My AI provider is limiting requests right now. Please try again later."
          : status === 503 ? "My AI provider is temporarily overloaded. Your request didn't finish. Please try again shortly."
          : "Something went wrong on my end. Try again in a minute?";
        finals.set(id, { reply: line, error: `${status ?? ""} ${message}`.trim() });
        settleLive(id, line, false, `Ellie failed to answer: ${message}`);
      }
    });
    return true;
  },
  withdraw: () => false,
  draft: (text, signal) => draftVoiceTurn(chatOf(), text, signal),
  record: (text, reply) => { recordVoiceTurn(chatOf(), text, reply); return true; },
}, secret, 60_000);
await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
const HOLD_LINE = "This is taking a while. I'll send the answer to your WhatsApp.";
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/turn`;

// replied: a real answer. held: the 10 s holding line, the answer going to WhatsApp. saidSo: a spoken failure line.
type Outcome = "replied" | "held" | "saidSo" | "failed";
type TurnResult = { scenario: string; kind: string; run: number; turn: number; ok: boolean; failures: string[]; error?: string;
  outcome: Outcome; laterReply?: string; laterMs?: number;
  tools: string[]; firstWordsMs?: number; firstStatusMs?: number; replyMs: number; streamedFirst: boolean; reply: string; statuses: string[] };
const results: TurnResult[] = [];

async function turn(text: string, heard?: string) {
  const t0 = performance.now();
  const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
  const draftId = `draft-${randomBytes(4).toString("hex")}`, extra = heard !== undefined ? { heard } : {};
  const draft = new AbortController();
  fetch(url.replace("/v1/turn", "/v1/draft"), { method: "POST", headers, signal: draft.signal,
    body: JSON.stringify({ requestId: draftId, text, ...extra }) }).then(r => r.text()).catch(() => {});
  await new Promise(r => setTimeout(r, endpointMs));
  const requestId = `eval-${randomBytes(4).toString("hex")}`;
  const res = await fetch(url, { method: "POST", headers,
    body: JSON.stringify({ requestId, text, stream: true, draftId, ...extra }) });
  let buf = "", reply = "", error: string | undefined, first: number | undefined, firstStatus: number | undefined, streamedFirst = false;
  const statuses: string[] = [], deltas: string[] = [];
  for await (const chunk of res.body as any) {
    buf += Buffer.from(chunk).toString();
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const o = JSON.parse(line), now = performance.now() - t0;
      if (o.delta) { deltas.push(o.delta); if (first === undefined) { first = now; streamedFirst = true; } }
      if (o.status) { statuses.push(o.status); firstStatus ??= now; }
      if (o.reply !== undefined) { reply = o.reply; first ??= now; }
      if (o.error) error = o.error;
    }
  }
  draft.abort();
  if (!res.ok && !error) error = `HTTP ${res.status}`;
  const replyMs = performance.now() - t0;
  // The live endpoint queues the turn under its own id; the harness only knows its requestId, so match the final by
  // order: the newest entry once the queue has run.
  let outcome: Outcome = error ? "failed" : "replied", laterReply: string | undefined, laterMs: number | undefined;
  if (!error && reply === HOLD_LINE) {
    outcome = "held";
    await queue;
    laterMs = performance.now() - t0;
  }
  const fin = [...finals.values()].at(-1);
  finals.clear();
  if (outcome === "held") laterReply = fin?.reply;
  if (!error && fin?.error) { outcome = "saidSo"; error = fin.error; }
  return { reply, error, outcome, laterReply, laterMs, firstWordsMs: first, firstStatusMs: firstStatus, replyMs, streamedFirst, statuses };
}

const started = new Date();
for (let r = 0; r < repeat; r++) for (const s of chosen) {
  current = users.find(u => u.id === `eval-${runTag}-${s.id}-${r}`)!;
  const jid = `${current.phone}@s.whatsapp.net`;
  for (const [i, t] of s.turns.entries()) {
    const before = stateOf(jid);
    toolLog = [];
    const out = await turn(t.say, t.heard);
    // A held turn is checked on the answer it later sent to WhatsApp.
    const seen = { reply: out.laterReply ?? out.reply, statuses: out.statuses, reminders: remindersOf(jid), tz, webSearch: config.webSearch };
    const failures = out.error ? [`error: ${out.error}`] : (t.checks ?? []).map(c => c(seen)).filter((x): x is string => !!x);
    // On every turn: a reply that says something was made, changed or cancelled when nothing it could mean changed.
    const claim = /\b(i'?ve|i have|i just|i'?ll|done|got it)\b[^.!?]{0,40}\b(updated|changed|moved|cancell?ed|removed|deleted|set|remind you)\b/i.exec(seen.reply);
    if (!out.error && claim && stateOf(jid) === before) failures.push(`claims "${claim[0]}" with nothing done`);
    results.push({ scenario: s.id, kind: s.kind, run: r, turn: i, ok: !failures.length, failures, tools: [...toolLog], ...out });
    process.stdout.write(`${failures.length ? "✗" : "✓"} ${s.id}#${i} ${out.outcome} ${Math.round(out.firstWordsMs ?? out.replyMs)} ms${failures.length ? "  " + failures.join("; ").slice(0, 160) : ""}\n`);
    await new Promise(res => setTimeout(res, gapMs));
  }
}
server.close();

// Scorecard.
const q = (xs: number[], p: number) => { const v = [...xs].sort((a, b) => a - b); return v.length ? Math.round(v[Math.min(v.length - 1, Math.floor(v.length * p))]) : undefined; };
// Speed counts real answers only: a holding line or a failure line is fast but answers nothing.
const ok = results.filter(r => r.outcome === "replied");
const first = ok.map(r => r.firstWordsMs ?? r.replyMs);
const scen = new Map<string, boolean>();
for (const r of results) scen.set(`${r.scenario}/${r.run}`, (scen.get(`${r.scenario}/${r.run}`) ?? true) && r.ok);
const byKind = (k: string[]) => { const xs = [...scen].filter(([id]) => k.includes(chosen.find(s => s.id === id.split("/")[0])!.kind)); return `${xs.filter(x => x[1]).length}/${xs.length}`; };
const falseClaims = results.filter(r => r.failures.some(f => f.startsWith("claims"))).length;
// The live release folder is named after its commit; a checkout has git.
const commit = (() => { const m = /inkling-releases\/([0-9a-f]{7})/.exec(realpathSync("src")); if (m) return m[1];
  try { return execSync("git rev-parse --short HEAD").toString().trim(); } catch { return "unknown"; } })();
const summary = {
  commit, endpointMs, started: started.toISOString(), host: execSync("hostname").toString().trim(), model: config.liveModel ?? config.model, repeat,
  turns: results.length, failedRequests: results.filter(r => r.error).length,
  outcomes: Object.fromEntries((["replied", "held", "saidSo", "failed"] as const).map(o => [o, results.filter(r => r.outcome === o).length])),
  heldAnswerMs: { p50: q(results.flatMap(r => r.laterMs ?? []), .5), max: q(results.flatMap(r => r.laterMs ?? []), 1) },
  rateLimited: results.filter(r => /\b429\b|RESOURCE_EXHAUSTED/.test(r.error ?? "")).length,
  overloaded: results.filter(r => /\b503\b|UNAVAILABLE|high demand/.test(r.error ?? "")).length,
  firstWords: { n: first.length, p50: q(first, .5), p90: q(first, .9), max: q(first, 1) },
  streamedFirstShare: `${ok.filter(r => r.streamedFirst).length}/${ok.length}`,
  fullReply: { p50: q(ok.map(r => r.replyMs), .5), p90: q(ok.map(r => r.replyMs), .9) },
  scenariosPassed: `${[...scen.values()].filter(Boolean).length}/${scen.size}`,
  taskSuccess: byKind(["tool", "cancel", "hinglish"]), cannotHonest: byKind(["cannot"]), falseClaims,
  turnChecksPassed: `${results.filter(r => r.ok).length}/${results.length}`, sentElsewhere: sentElsewhere.length,
};
console.log(JSON.stringify(summary, null, 1));
mkdirSync(path.join(import.meta.dirname, "runs"), { recursive: true });
const out = path.join(import.meta.dirname, "runs", `${started.toISOString().replace(/[:.]/g, "-")}-${commit}.json`);
writeFileSync(out, JSON.stringify({ summary, results }, null, 1));
console.log(`wrote ${out}`);
if (!process.env.EVAL_KEEP) rmSync(dataDir, { recursive: true, force: true });
process.exit(0);
