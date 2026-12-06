// One trace event format shared by every component (Python frontend writes the same fields).
// mono_ns comes from the emitting process's monotonic clock: compare it only within one process.
import { appendFileSync } from "node:fs";
import { hrtime } from "node:process";

export type TraceStatus = "ok" | "error" | "unavailable";

export type TraceEvent = {
  v: 1;
  session: string;
  conversation?: string;
  utterance?: string;
  trace?: string;
  task?: string;
  revision?: number;
  component: string;
  event: string;
  mono_ns: string;
  wall_ms: number;
  status: TraceStatus;
  meta?: Record<string, unknown>;
};

export type TraceInput = Omit<TraceEvent, "v" | "mono_ns" | "wall_ms" | "status"> & { status?: TraceStatus };

export type Tracer = (e: TraceInput) => TraceEvent;

export function tracer(sink: (e: TraceEvent) => void): Tracer {
  return (e) => {
    const event: TraceEvent = { v: 1, status: "ok", ...e, mono_ns: hrtime.bigint().toString(), wall_ms: Date.now() };
    sink(event);
    return event;
  };
}

export const fileSink = (path: string) => (e: TraceEvent) => appendFileSync(path, JSON.stringify(e) + "\n");
