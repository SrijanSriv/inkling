// Path "ellie": the turn goes to the Ellie already running on the Pi (src/live-turns.ts there), which queues it in
// the owner's chat and answers with the reply text. Closing the request is how a cancel or revision reaches it.
import type { EllieTurn, EnqueueTurn } from "./ellie-backend.ts";

export type PiOptions = { url: string; secret: string; timeoutMs: number; fetch?: typeof fetch };

export function piEnqueue({ url, secret, timeoutMs, fetch: f = fetch }: PiOptions): EnqueueTurn {
  const endpoint = new URL("/v1/turn", url).toString();
  return async (turn: EllieTurn) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await f(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId: turn.requestId, text: turn.text }),
        signal: AbortSignal.any([turn.signal, timeout]),
      });
    } catch (err) {
      if (turn.signal.aborted) throw new Error("cancelled");
      if (timeout.aborted) throw new Error(`Ellie on the Pi did not answer within ${Math.round(timeoutMs / 1000)} s`);
      const code = (err as { cause?: { code?: string } }).cause?.code;
      throw new Error(`Ellie on the Pi is unreachable at ${new URL(url).host}${code ? ` (${code})` : ""}`);
    }
    const body = (await res.json().catch(() => ({}))) as { reply?: string; error?: string };
    if (res.status === 401) throw new Error("Ellie on the Pi rejected the live secret");
    if (!res.ok) throw new Error(body.error ? `Ellie on the Pi: ${body.error}` : `Ellie on the Pi answered HTTP ${res.status}`);
    if (typeof body.reply !== "string") throw new Error("Ellie on the Pi sent no reply text");
    return body.reply;
  };
}
