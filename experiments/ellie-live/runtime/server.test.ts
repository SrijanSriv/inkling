import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { runtimeServer } from "./server.ts";
import { deterministicBackend, deterministicFact } from "./deterministic-backend.ts";

async function withServer(fn: (base: string) => Promise<void>) {
  const { server } = runtimeServer(deterministicBackend({ seed: "srv", delayMs: 30 }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  try { await fn(base); } finally { server.closeAllConnections(); server.close(); }
}

const post = (url: string, body: unknown = {}) =>
  fetch(url, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);

// Reads server-sent events until `until` returns true for one of them.
async function collect(base: string, until: (e: any) => boolean): Promise<any[]> {
  const res = await fetch(`${base}/events`);
  const reader = res.body!.getReader();
  const seen: any[] = [];
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return seen;
    buf += new TextDecoder().decode(value);
    for (const m of buf.split("\n\n").slice(0, -1)) if (m.startsWith("data: ")) seen.push(JSON.parse(m.slice(6)));
    buf = buf.slice(buf.lastIndexOf("\n\n") + 2);
    if (seen.some(until)) { reader.cancel(); return seen; }
  }
}

test("a delegated task streams its revised result and never the stale one", async () => {
  await withServer(async (base) => {
    const events = collect(base, (e) => e.type === "task.delivery");
    await new Promise((r) => setTimeout(r, 10));
    const t = await post(`${base}/tasks`, { requestId: "q1", objective: "where is she waiting" });
    const r = await post(`${base}/tasks/${t.id}/revise`, { instruction: "the evening one" });
    assert.equal(r.revision, 2);
    const deliveries = (await events).filter((e) => e.type === "task.delivery");
    assert.deepEqual(deliveries.map((d) => [d.revision, d.text]), [[2, deterministicFact("srv", "where is she waiting\nUpdate: the evening one", 2).text]]);
  });
});

test("cancel over HTTP stops delivery and bad requests are refused", async () => {
  await withServer(async (base) => {
    const t = await post(`${base}/tasks`, { requestId: "q2", objective: "x" });
    assert.deepEqual(await post(`${base}/tasks/${t.id}/cancel`), { cancelled: true });
    await new Promise((r) => setTimeout(r, 60));
    const state = await fetch(`${base}/tasks/${t.id}`).then((r) => r.json());
    assert.equal(state.state, "cancelled");
    assert.equal((await fetch(`${base}/tasks`, { method: "POST", body: "{}" })).status, 400);
  });
});
