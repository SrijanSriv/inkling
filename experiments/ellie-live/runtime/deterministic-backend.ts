// A stand-in for Ellie that waits, then returns a fact no model could know in advance.
// The fact depends only on (seed, objective, revision), so runs are repeatable and revisions are distinguishable.
import { createHash } from "node:crypto";
import type { Backend } from "./tasks.ts";

const NAMES = ["Priya", "Marcus", "Elena", "Tobias", "Nadia", "Oliver", "Farah", "Daniel"];
const PLACES = ["platform", "locker", "gate", "room", "bay", "counter"];
const DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

export type Fact = { text: string; name: string; place: string; digits: string };

export function deterministicFact(seed: string, objective: string, revision: number): Fact {
  const h = createHash("sha256").update(`${seed}\0${objective}\0${revision}`).digest();
  const name = NAMES[h[0] % NAMES.length];
  const place = PLACES[h[1] % PLACES.length];
  const digits = [h[2], h[3], h[4], h[5]].map((b) => String(b % 10)).join("");
  const spoken = [...digits].map((d) => DIGITS[+d]).join(" ");
  return { text: `${name} is waiting at ${place} ${spoken}.`, name, place, digits };
}

export type DeterministicOptions = { seed: string; delayMs: number; failWith?: string; partialAfterMs?: number };

export function deterministicBackend(o: DeterministicOptions): Backend {
  return {
    run: (task, signal, emit) =>
      new Promise<void>((resolve) => {
        const timers: NodeJS.Timeout[] = [];
        signal.addEventListener("abort", () => { timers.forEach(clearTimeout); resolve(); });
        if (o.partialAfterMs !== undefined && o.partialAfterMs < o.delayMs) {
          timers.push(setTimeout(() => emit({ kind: "partial", text: "Still checking." }), o.partialAfterMs));
        }
        timers.push(
          setTimeout(() => {
            if (o.failWith) emit({ kind: "error", error: o.failWith });
            else emit({ kind: "result", text: deterministicFact(o.seed, task.objective, task.revision).text });
            resolve();
          }, o.delayMs),
        );
      }),
  };
}
