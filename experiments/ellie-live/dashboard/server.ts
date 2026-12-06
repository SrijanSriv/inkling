// Local evaluation dashboard. Loopback only. Serves the page, the recorded results, saved audio, and the task
// runtime (in-process, deterministic backend) so tasks can be submitted, revised and cancelled from the page.
//   ELLIE_LIVE_RESULTS=../results npx tsx server.ts   ->  http://127.0.0.1:8790
import { createReadStream, existsSync, readFileSync, appendFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeServer } from "../runtime/server.ts";
import { deterministicBackend } from "../runtime/deterministic-backend.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const results = resolve(here, process.env.ELLIE_LIVE_RESULTS ?? "../results");
const port = Number(process.env.ELLIE_LIVE_DASHBOARD_PORT ?? 8790);
const { server: runtime } = runtimeServer(deterministicBackend({ seed: "dashboard", delayMs: Number(process.env.ELLIE_LIVE_DELAY_MS ?? 4000) }));

const types: Record<string, string> = { ".html": "text/html", ".json": "application/json", ".wav": "audio/wav", ".jsonl": "application/x-ndjson", ".csv": "text/csv" };

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname.startsWith("/v1/")) return runtime.emit("request", req, res);
  if (url.pathname === "/" ) return res.writeHead(200, { "content-type": "text/html" }).end(readFileSync(join(here, "index.html")));
  if (url.pathname === "/ratings" && req.method === "POST") {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 8000) req.destroy(); });
    req.on("end", () => {
      const rating = JSON.parse(raw);
      appendFileSync(join(results, "ratings.jsonl"), JSON.stringify({ ...rating, saved_ms: Date.now() }) + "\n");
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    return;
  }
  if (url.pathname === "/files") {
    const list = (dir: string): string[] => readdirSync(dir).flatMap((f) => statSync(join(dir, f)).isDirectory() ? list(join(dir, f)).map((x) => `${f}/${x}`) : [f]);
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(list(results)));
  }
  if (url.pathname.startsWith("/results/")) {
    const path = normalize(join(results, decodeURIComponent(url.pathname.slice(9))));
    if (!path.startsWith(results) || !existsSync(path)) return res.writeHead(404).end();
    const ext = path.slice(path.lastIndexOf("."));
    res.writeHead(200, { "content-type": types[ext] ?? "application/octet-stream" });
    return createReadStream(path).pipe(res);
  }
  res.writeHead(404).end();
}).listen(port, "127.0.0.1", () => console.log(`ellie-live dashboard on http://127.0.0.1:${port} (results: ${results})`));
