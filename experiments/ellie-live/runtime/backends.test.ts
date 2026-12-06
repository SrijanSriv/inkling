// Both real backend paths with the model and the Pi stubbed: success, each failure, cancel and revise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { ellieBackend } from "./ellie-backend.ts";
import { localEnqueue, offlineActions, NeedsWhatsApp, type Inkling } from "./local-ellie.ts";
import { piEnqueue } from "./pi-ellie.ts";
import { chooseBackend, missing, SetupError } from "./choose-backend.ts";
import { TaskRuntime } from "./tasks.ts";

const scratch = mkdtempSync(path.join(tmpdir(), "ellie-live-test-"));
writeFileSync(path.join(scratch, "users.json"), JSON.stringify({ users: [] }));
process.env.INKLING_DATA_DIR = scratch;
const { liveServer, authorized, privateAddress, settleLive } = await import("../../../src/live-turns.ts");

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await tick(5); };
const deliveries = (rt: TaskRuntime) => rt.take().map((d) => [d.kind, d.text]);

// ---- path "gemini": inkling's respond() in-process, stubbed here ----

type Call = { text: string; finish: (reply: string) => void; fail: (e: Error) => void; actions: ReturnType<typeof offlineActions> };
function fakeInkling(draftAfter = false) {
  const calls: Call[] = [];
  let draftAt = 0;
  const inkling: Inkling<{ id: string }, string, ReturnType<typeof offlineActions>> = {
    owner: { id: "sam" },
    chat: (u) => u.id,
    respond: (_chat, batch, actions) => new Promise((finish, fail) => {
      calls.push({ text: batch[0].text, finish: (r) => { if (draftAfter) draftAt = Date.now(); finish(r); }, fail, actions });
    }),
    takeDraft: (_id, since) => { const d = draftAt >= since; draftAt = 0; return d; },
  };
  return { calls, rt: new TaskRuntime(ellieBackend(localEnqueue(inkling, offlineActions))) };
}

test("gemini: the agent's reply is the task's result, with anything it sent to the chat first", async () => {
  const { calls, rt } = fakeInkling();
  rt.submit({ requestId: "r1", objective: "what is 17 times 23" });
  await until(() => calls.length === 1);
  await calls[0].actions.send("Working it out.");
  calls[0].finish("391");
  await until(() => rt.list()[0].state !== "running");
  assert.deepEqual(deliveries(rt), [["result", "Working it out.\n\n391"]]);
});

test("gemini: a provider error (no key, bad key, network down) reaches the frontend as a failure with its message", async () => {
  for (const message of ["Set GEMINI_API_KEY or INKLING_GEMINI_API_KEY_FILE for Gemini.", "400 API key not valid. Please pass a valid API key.", "fetch failed"]) {
    const { calls, rt } = fakeInkling();
    rt.submit({ requestId: "r1", objective: "x" });
    await until(() => calls.length === 1);
    calls[0].fail(new Error(message));
    await until(() => rt.list()[0].state !== "running");
    assert.deepEqual(deliveries(rt), [["failed", message]]);
  }
});

test("gemini: a draft waiting for a yes is dropped and the result says nothing was sent", async () => {
  const { calls, rt } = fakeInkling(true);
  rt.submit({ requestId: "r1", objective: "email Alex that I'm late" });
  await until(() => calls.length === 1);
  calls[0].finish("Here's the email. Send it?");
  await until(() => rt.list()[0].state !== "running");
  const [[kind, text]] = deliveries(rt);
  assert.equal(kind, "result");
  assert.match(text, /Nothing was sent: approving needs a typed yes in WhatsApp/);
});

test("gemini: actions that need WhatsApp refuse with that reason", async () => {
  const a = offlineActions([]);
  await assert.rejects(a.sendImage(), NeedsWhatsApp);
  assert.throws(() => a.reminders.add(), /Reminders need WhatsApp/);
});

test("gemini: an empty reply is a failure, not silence", async () => {
  const { calls, rt } = fakeInkling();
  rt.submit({ requestId: "r1", objective: "x" });
  await until(() => calls.length === 1);
  calls[0].finish("  ");
  await until(() => rt.list()[0].state !== "running");
  assert.deepEqual(deliveries(rt), [["failed", "Ellie finished the turn without a reply"]]);
});

test("gemini: cancel mid-turn ends the task at once and the late reply is dropped", async () => {
  const { calls, rt } = fakeInkling();
  const t = rt.submit({ requestId: "r1", objective: "x" });
  await until(() => calls.length === 1);
  rt.cancel(t.id);
  calls[0].finish("too late");
  await tick(10);
  assert.equal(rt.get(t.id)!.state, "cancelled");
  assert.deepEqual(deliveries(rt), []);
});

test("gemini: a revision waits for the running turn, and only the revised reply is delivered", async () => {
  const { calls, rt } = fakeInkling();
  const t = rt.submit({ requestId: "r1", objective: "table for two" });
  await until(() => calls.length === 1);
  rt.revise(t.id, "make it four");
  await tick(10);
  assert.equal(calls.length, 1, "the revision must not start while the old turn still writes history");
  calls[0].finish("Two it is.");
  await until(() => calls.length === 2);
  assert.match(calls[1].text, /Update: make it four/);
  calls[1].finish("Four it is.");
  await until(() => rt.get(t.id)!.state !== "running");
  assert.deepEqual(deliveries(rt), [["result", "Four it is."]]);
});

// ---- path "ellie": the Pi's live-turns endpoint (the real one, on loopback) with a stubbed queue ----

const SECRET = "s".repeat(40);
function fakePi(opts: { available?: boolean; timeoutMs?: number } = {}) {
  const queued: { id: string; text: string }[] = [];
  const withdrawn: string[] = [];
  const server = liveServer({
    available: () => opts.available ?? true,
    submit: (id, text) => { queued.push({ id, text }); return true; },
    withdraw: (id) => { withdrawn.push(id); return true; },
  }, SECRET, opts.timeoutMs ?? 5_000);
  return new Promise<{ url: string; queued: typeof queued; withdrawn: string[]; close: () => void }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, queued, withdrawn,
      close: () => { server.closeAllConnections(); server.close(); },
    })));
}
const piRuntime = (url: string, secret = SECRET, timeoutMs = 5_000) => new TaskRuntime(ellieBackend(piEnqueue({ url, secret, timeoutMs })));

test("ellie: the turn is queued for the owner and the queue's reply is the result", async () => {
  const pi = await fakePi();
  const rt = piRuntime(pi.url);
  rt.submit({ requestId: "r1", objective: "what time is it in Tokyo" });
  await until(() => pi.queued.length === 1);
  assert.equal(pi.queued[0].text, "what time is it in Tokyo");
  settleLive(pi.queued[0].id, "It's 3 am in Tokyo.");
  await until(() => rt.list()[0].state !== "running");
  assert.deepEqual(deliveries(rt), [["result", "It's 3 am in Tokyo."]]);
  pi.close();
});

test("ellie: Ellie's own failure, a wrong secret, WhatsApp down and an unreachable Pi each fail with what happened", async () => {
  const pi = await fakePi();
  let rt = piRuntime(pi.url);
  rt.submit({ requestId: "r1", objective: "x" });
  await until(() => pi.queued.length === 1);
  settleLive(pi.queued[0].id, "Ellie failed to answer: 429 rate limited", true);
  await until(() => rt.list()[0].state !== "running");
  assert.deepEqual(deliveries(rt), [["failed", "Ellie on the Pi: Ellie failed to answer: 429 rate limited"]]);

  rt = piRuntime(pi.url, "wrong".repeat(10));
  rt.submit({ requestId: "r2", objective: "x" });
  await until(() => rt.list()[0].state !== "running");
  assert.deepEqual(deliveries(rt), [["failed", "Ellie on the Pi rejected the live secret"]]);
  assert.equal(pi.queued.length, 1, "nothing is queued without the secret");
  pi.close();

  const down = await fakePi({ available: false });
  rt = piRuntime(down.url);
  rt.submit({ requestId: "r3", objective: "x" });
  await until(() => rt.list()[0].state !== "running");
  assert.deepEqual(deliveries(rt), [["failed", "Ellie on the Pi: Ellie's WhatsApp is not connected right now"]]);
  down.close();

  rt = piRuntime(pi.url);  // closed now
  rt.submit({ requestId: "r4", objective: "x" });
  await until(() => rt.list()[0].state !== "running");
  const [[kind, text]] = deliveries(rt);
  assert.equal(kind, "failed");
  assert.match(text, /^Ellie on the Pi is unreachable at 127\.0\.0\.1:\d+ \(ECONNREFUSED\)$/);
});

test("ellie: the Pi's own timeout and the runtime's timeout both fail as timeouts", async () => {
  const slow = await fakePi({ timeoutMs: 50 });
  let rt = piRuntime(slow.url);
  rt.submit({ requestId: "r1", objective: "x" });
  await until(() => rt.list()[0].state !== "running");
  assert.deepEqual(deliveries(rt), [["failed", "Ellie on the Pi: No reply within 0 s"]]);
  slow.close();

  const pi = await fakePi();
  rt = piRuntime(pi.url, SECRET, 50);
  rt.submit({ requestId: "r2", objective: "x" });
  await until(() => rt.list()[0].state !== "running");
  assert.deepEqual(deliveries(rt), [["failed", "Ellie on the Pi did not answer within 0 s"]]);
  pi.close();
});

test("ellie: cancel mid-turn withdraws the queued turn on the Pi", async () => {
  const pi = await fakePi();
  const rt = piRuntime(pi.url);
  const t = rt.submit({ requestId: "r1", objective: "x" });
  await until(() => pi.queued.length === 1);
  rt.cancel(t.id);
  await until(() => pi.withdrawn.length === 1);
  assert.deepEqual(pi.withdrawn, [pi.queued[0].id]);
  settleLive(pi.queued[0].id, "late");  // nobody waits any more
  await tick(10);
  assert.deepEqual(deliveries(rt), []);
  pi.close();
});

test("ellie: a revision withdraws the old turn and only the revised reply is delivered", async () => {
  const pi = await fakePi();
  const rt = piRuntime(pi.url);
  const t = rt.submit({ requestId: "r1", objective: "table for two" });
  await until(() => pi.queued.length === 1);
  rt.revise(t.id, "make it four");
  await until(() => pi.queued.length === 2 && pi.withdrawn.length === 1);
  assert.equal(pi.withdrawn[0], pi.queued[0].id);
  assert.match(pi.queued[1].text, /Update: make it four/);
  settleLive(pi.queued[1].id, "Four it is.");
  await until(() => rt.get(t.id)!.state !== "running");
  assert.deepEqual(deliveries(rt), [["result", "Four it is."]]);
  pi.close();
});

test("ellie: the endpoint takes only loopback or Tailscale addresses and the exact bearer secret", () => {
  for (const a of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "100.101.102.103", "fd7a:115c:a1e0::1"]) assert.ok(privateAddress(a), a);
  for (const a of ["0.0.0.0", "::", "192.168.1.10", "100.128.0.1", "8.8.8.8", ""]) assert.ok(!privateAddress(a), a);
  assert.ok(authorized(`Bearer ${SECRET}`, SECRET));
  for (const h of [undefined, SECRET, `Bearer ${SECRET}x`, `bearer ${SECRET}`, "Bearer "]) assert.ok(!authorized(h, SECRET), String(h));
});

// ---- the startup switch ----

test("the switch names what a chosen path is missing and never falls back", async () => {
  assert.equal((await chooseBackend({})).label, "deterministic, 3000 ms");
  await assert.rejects(chooseBackend({ ELLIE_LIVE_BACKEND: "pi" }), SetupError);
  await assert.rejects(chooseBackend({ ELLIE_LIVE_BACKEND: "ellie" }), /ELLIE_LIVE_PI_URL.*\n.*ELLIE_LIVE_PI_SECRET/s);
  const gaps = missing("gemini", { INKLING_DATA_DIR: "data" });
  assert.ok(gaps.some((g) => g.startsWith("GEMINI_API_KEY or")), "no key");
  assert.ok(gaps.some((g) => g.startsWith("INKLING_SECRET_KEY")));
  assert.ok(gaps.includes("INKLING_DATA_DIR must not be the repo's data/ folder"));
  assert.deepEqual(missing("gemini", { GEMINI_API_KEY: "k", INKLING_SECRET_KEY: "s", INKLING_DATA_DIR: scratch }), []);
  assert.match(missing("gemini", { GEMINI_API_KEY: "k", INKLING_SECRET_KEY: "s", INKLING_DATA_DIR: scratch, INKLING_AI_PROVIDER: "azure" })[0], /needs gemini/);
});
