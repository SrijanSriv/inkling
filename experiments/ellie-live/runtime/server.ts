// The task runtime over HTTP for a voice frontend in another process. Loopback only, versioned under /v1.
//   POST /v1/tasks {requestId, objective}         -> task
//   POST /v1/tasks/:id/revise {instruction}       -> task (new revision)
//   POST /v1/tasks/:id/cancel                     -> {cancelled}
//   GET  /v1/tasks[/:id]                          -> task(s)
//   GET  /v1/events                               -> server-sent events (RuntimeEvent JSON per message)
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { TaskRuntime, type Backend, type RuntimeEvent } from "./tasks.ts";
import type { Tracer } from "./trace.ts";

export function runtimeServer(backend: Backend, trace?: Tracer): { server: Server; runtime: TaskRuntime } {
  const listeners = new Set<ServerResponse>();
  const runtime = new TaskRuntime(backend, (e: RuntimeEvent) => {
    trace?.({ session: "runtime", component: "runtime", event: e.type, task: e.taskId, revision: e.revision,
      ...(e.type === "task.delivery" ? { status: e.kind === "failed" ? "error" : "ok", meta: { kind: e.kind, ...(e.kind === "failed" ? { error: e.text } : {}) } } : {}) });
    const line = `data: ${JSON.stringify(e)}\n\n`;
    for (const res of listeners) res.write(line);
  });

  const body = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 16_000) throw new Error("body too large");
    }
    return raw ? JSON.parse(raw) : {};
  };
  const send = (res: ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const [, v, kind, id, action] = url.pathname.split("/");
      if (v !== "v1") return send(res, 404, { error: "not found" });
      if (kind === "events" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": connected\n\n");
        listeners.add(res);
        req.on("close", () => listeners.delete(res));
        return;
      }
      if (kind !== "tasks") return send(res, 404, { error: "not found" });
      if (req.method === "GET") {
        if (!id) return send(res, 200, runtime.list());
        const task = runtime.get(id);
        return task ? send(res, 200, task) : send(res, 404, { error: "unknown task" });
      }
      if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
      const b = await body(req);
      if (!id) {
        if (typeof b.requestId !== "string" || typeof b.objective !== "string") return send(res, 400, { error: "requestId and objective are required" });
        return send(res, 200, runtime.submit({ requestId: b.requestId, objective: b.objective }));
      }
      if (action === "revise") {
        if (typeof b.instruction !== "string") return send(res, 400, { error: "instruction is required" });
        return send(res, 200, runtime.revise(id, b.instruction));
      }
      if (action === "cancel") return send(res, 200, { cancelled: runtime.cancel(id) });
      return send(res, 404, { error: "not found" });
    } catch (err) {
      send(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  return { server, runtime };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { chooseBackend, SetupError } = await import("./choose-backend.ts");
  const { tracer, fileSink } = await import("./trace.ts");
  const port = Number(process.env.ELLIE_LIVE_PORT ?? 8791);
  const trace = process.env.ELLIE_LIVE_TRACE ? tracer(fileSink(process.env.ELLIE_LIVE_TRACE)) : undefined;
  let chosen;
  try {
    chosen = await chooseBackend(process.env);
  } catch (err) {
    console.error(err instanceof SetupError ? err.message : `backend failed to start: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  const { server } = runtimeServer(chosen.backend, trace);
  server.listen(port, "127.0.0.1", () => console.log(`ellie-live runtime on http://127.0.0.1:${port}/v1 (${chosen.label})`));
}
