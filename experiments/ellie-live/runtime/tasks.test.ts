import { test } from "node:test";
import assert from "node:assert/strict";
import { TaskRuntime, type Backend, type BackendEmit } from "./tasks.ts";
import { deterministicBackend, deterministicFact } from "./deterministic-backend.ts";

// A backend the test drives by hand: each run parks until the test emits for it.
function manualBackend() {
  const runs: { taskId: string; revision: number; objective: string; emit: (e: BackendEmit) => void; signal: AbortSignal }[] = [];
  const backend: Backend = {
    run: (task, signal, emit) =>
      new Promise<void>((resolve) => {
        runs.push({ ...task, emit, signal });
        signal.addEventListener("abort", () => resolve());
      }),
  };
  return { backend, runs };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("submit is idempotent per request id", () => {
  const { backend, runs } = manualBackend();
  const rt = new TaskRuntime(backend);
  const a = rt.submit({ requestId: "r1", objective: "find the locker code" });
  const b = rt.submit({ requestId: "r1", objective: "find the locker code" });
  assert.equal(a.id, b.id);
  assert.equal(a.revision, 1);
  assert.equal(runs.length, 1);
});

test("a result is delivered exactly once, even when the backend repeats it", async () => {
  const { backend, runs } = manualBackend();
  const rt = new TaskRuntime(backend);
  const t = rt.submit({ requestId: "r1", objective: "x" });
  runs[0].emit({ kind: "result", text: "code 4817" });
  runs[0].emit({ kind: "result", text: "code 4817" });
  await tick();
  assert.deepEqual(rt.take().map((d) => [d.taskId, d.revision, d.text]), [[t.id, 1, "code 4817"]]);
  assert.deepEqual(rt.take(), []);
  assert.equal(rt.get(t.id)?.state, "completed");
});

test("revising a task drops the old revision's late result", async () => {
  const { backend, runs } = manualBackend();
  const rt = new TaskRuntime(backend);
  const t = rt.submit({ requestId: "r1", objective: "book a table for two" });
  const revised = rt.revise(t.id, "make it four people");
  assert.equal(revised.revision, 2);
  assert.ok(runs[0].signal.aborted, "old revision's run is aborted");
  assert.match(runs[1].objective, /four people/);
  runs[0].emit({ kind: "result", text: "table for two" });
  runs[1].emit({ kind: "result", text: "table for four" });
  await tick();
  assert.deepEqual(rt.take().map((d) => d.text), ["table for four"]);
});

test("a cancelled task never delivers, and its backend run is aborted", async () => {
  const { backend, runs } = manualBackend();
  const rt = new TaskRuntime(backend);
  const t = rt.submit({ requestId: "r1", objective: "x" });
  rt.cancel(t.id);
  assert.ok(runs[0].signal.aborted);
  runs[0].emit({ kind: "result", text: "too late" });
  await tick();
  assert.deepEqual(rt.take(), []);
  assert.equal(rt.get(t.id)?.state, "cancelled");
});

test("cancelling one of several tasks leaves the others alone", async () => {
  const { backend, runs } = manualBackend();
  const rt = new TaskRuntime(backend);
  const a = rt.submit({ requestId: "a", objective: "weather" });
  const b = rt.submit({ requestId: "b", objective: "train time" });
  rt.cancel(a.id);
  runs[1].emit({ kind: "result", text: "the 6:40 train" });
  await tick();
  assert.deepEqual(rt.take().map((d) => [d.taskId, d.text]), [[b.id, "the 6:40 train"]]);
});

test("a backend failure is delivered as a failure, not as a result", async () => {
  const { backend, runs } = manualBackend();
  const rt = new TaskRuntime(backend);
  const t = rt.submit({ requestId: "r1", objective: "x" });
  runs[0].emit({ kind: "error", error: "calendar unavailable" });
  await tick();
  assert.deepEqual(rt.take().map((d) => [d.kind, d.text]), [["failed", "calendar unavailable"]]);
  assert.equal(rt.get(t.id)?.state, "failed");
});

test("a backend that throws is reported as failed", async () => {
  const rt = new TaskRuntime({ run: async () => { throw new Error("boom"); } });
  const t = rt.submit({ requestId: "r1", objective: "x" });
  await tick();
  assert.equal(rt.get(t.id)?.state, "failed");
  assert.deepEqual(rt.take().map((d) => d.kind), ["failed"]);
});

test("partial results are deliverable and do not complete the task", async () => {
  const { backend, runs } = manualBackend();
  const rt = new TaskRuntime(backend);
  const t = rt.submit({ requestId: "r1", objective: "x" });
  runs[0].emit({ kind: "partial", text: "checked two of five shops" });
  await tick();
  assert.deepEqual(rt.take().map((d) => d.kind), ["partial"]);
  assert.equal(rt.get(t.id)?.state, "running");
});

test("an unknown task id cannot be revised or cancelled", () => {
  const rt = new TaskRuntime(manualBackend().backend);
  assert.throws(() => rt.revise("nope", "x"));
  assert.equal(rt.cancel("nope"), false);
});

test("the deterministic backend returns an unguessable fact after its delay", async () => {
  const backend = deterministicBackend({ seed: "s1", delayMs: 20 });
  const rt = new TaskRuntime(backend);
  const t = rt.submit({ requestId: "r1", objective: "what is the locker code" });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(rt.take(), [], "nothing before the delay");
  await new Promise((r) => setTimeout(r, 40));
  const [d] = rt.take();
  assert.equal(d.text, deterministicFact("s1", "what is the locker code", 1).text);
  assert.equal(d.taskId, t.id);
});

test("deterministic facts differ by revision and repeat for the same inputs", () => {
  assert.deepEqual(deterministicFact("s", "o", 1), deterministicFact("s", "o", 1));
  assert.notEqual(deterministicFact("s", "o", 1).text, deterministicFact("s", "o", 2).text);
});
