// One real smoke run of a backend path: harmless questions only, one at a time, through the runtime's HTTP API.
// The runtime server writes its own trace (task.accepted -> task.delivery), so latency is measured inside one
// process, from the runtime accepting the task to the result being ready for the frontend.
// Run: node --env-file=<env file> --import tsx runtime/smoke-backend.ts <gemini|ellie> <n> results/backend-<path>-<date>.jsonl
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const QUESTIONS = ["what is 17 times 23", "what time is it in Tokyo", "what is 144 divided by 12", "how many minutes are in 3 hours",
  "what is 15 percent of 80", "what day of the week is it today", "what is the square root of 169", "how many days are in a leap year"];
const [kind, nArg, out] = process.argv.slice(2);
if (!["gemini", "ellie"].includes(kind) || !out) throw new Error("usage: smoke-backend.ts <gemini|ellie> <n> <trace.jsonl>");
if (existsSync(out)) throw new Error(`${out} exists; pick a new file so runs never mix`);
const n = Number(nArg ?? 20), port = 8795, base = `http://127.0.0.1:${port}/v1`;

const server = spawn(process.execPath, ["--import", "tsx", path.join(import.meta.dirname, "server.ts")], {
  env: { ...process.env, ELLIE_LIVE_BACKEND: kind, ELLIE_LIVE_PORT: String(port), ELLIE_LIVE_TRACE: path.resolve(out) },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise<void>((ready, fail) => {
  server.stdout.on("data", (d: Buffer) => { process.stdout.write(d); if (d.includes("runtime on")) ready(); });
  server.once("exit", (code) => fail(new Error(`runtime exited with ${code} before starting`)));
});

const post = (p: string, body: unknown) => fetch(base + p, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json());
const outcomes: { q: string; state: string; text?: string }[] = [];
try {
  for (let i = 0; i < n; i++) {
    const q = QUESTIONS[i % QUESTIONS.length];
    const task = (await post("/tasks", { requestId: `smoke-${Date.now()}-${i}`, objective: q })) as { id: string };
    let t: { state: string } = { state: "running" };
    for (let w = 0; w < 1500 && t.state === "running"; w++) {
      await new Promise((r) => setTimeout(r, 100));
      t = await fetch(`${base}/tasks/${task.id}`).then((r) => r.json());
    }
    const text = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.task === task.id && e.event === "task.delivery");
    outcomes.push({ q, state: t.state, text: text ? "(delivered)" : undefined });
    console.log(`${i + 1}/${n} ${t.state}: ${q}`);
  }
} finally {
  server.kill();
}
const events = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const ms = events.filter((e) => e.event === "task.delivery").map((d) => {
  const a = events.find((e) => e.task === d.task && e.event === "task.accepted");
  return (Number(BigInt(d.mono_ns) - BigInt(a.mono_ns)) / 1e6);
}).sort((a, b) => a - b);
const pct = (q: number) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))];
console.log(JSON.stringify({ path: kind, n, completed: outcomes.filter((o) => o.state === "completed").length,
  failed: outcomes.filter((o) => o.state === "failed").length, p50_ms: pct(0.5), p90_ms: pct(0.9) }));
