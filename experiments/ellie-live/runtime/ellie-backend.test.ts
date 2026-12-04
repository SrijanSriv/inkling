import { test } from "node:test";
import assert from "node:assert/strict";
import { ellieBackend, type EllieTurn } from "./ellie-backend.ts";
import { TaskRuntime } from "./tasks.ts";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test("a task becomes one queued ellie turn tagged with its id and revision", async () => {
  const turns: EllieTurn[] = [];
  const rt = new TaskRuntime(ellieBackend(async (turn) => { turns.push(turn); return "Your next meeting is at four."; }));
  const t = rt.submit({ requestId: "r1", objective: "when is my next meeting" });
  await tick();
  assert.deepEqual(turns.map((x) => [x.requestId, x.text]), [[`${t.id}@1`, "when is my next meeting"]]);
  assert.deepEqual(rt.take().map((d) => [d.kind, d.text]), [["result", "Your next meeting is at four."]]);
});

test("ellie's failure reaches the frontend as a failure with its own message", async () => {
  const rt = new TaskRuntime(ellieBackend(async () => { throw new Error("Google Calendar is not connected"); }));
  rt.submit({ requestId: "r1", objective: "x" });
  await tick();
  assert.deepEqual(rt.take().map((d) => [d.kind, d.text]), [["failed", "Google Calendar is not connected"]]);
});

test("a revised task queues the revision with the update and only its reply is delivered", async () => {
  const pending: { turn: EllieTurn; reply: (s: string) => void }[] = [];
  const rt = new TaskRuntime(ellieBackend((turn) => new Promise((reply) => pending.push({ turn, reply }))));
  const t = rt.submit({ requestId: "r1", objective: "book a table for two" });
  await tick();
  rt.revise(t.id, "make it four");
  await tick();
  assert.equal(pending[1].turn.requestId, `${t.id}@2`);
  assert.match(pending[1].turn.text, /make it four/);
  pending[0].reply("Booked for two.");
  pending[1].reply("Booked for four.");
  await tick();
  assert.deepEqual(rt.take().map((d) => d.text), ["Booked for four."]);
});

test("a cancelled task tells ellie's turn to stop", async () => {
  let seen: AbortSignal | undefined;
  const rt = new TaskRuntime(ellieBackend((turn) => { seen = turn.signal; return new Promise(() => {}); }));
  const t = rt.submit({ requestId: "r1", objective: "x" });
  await tick();
  rt.cancel(t.id);
  assert.equal(seen?.aborted, true);
});
