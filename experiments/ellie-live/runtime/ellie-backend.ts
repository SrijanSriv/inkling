// Ellie as the runtime's backend. Each task revision becomes one turn in the owner's existing per-chat queue
// (src/index.ts), so it is ordered with typed messages and goes through respond() with all of its rules:
// memory, tools, drafts that wait for a yes. Nothing here decides permissions.
import type { Backend } from "./tasks.ts";

export type EllieTurn = { requestId: string; text: string; signal: AbortSignal };

// Supplied by the host process: queue the turn for the owner and resolve with Ellie's final reply text.
export type EnqueueTurn = (turn: EllieTurn) => Promise<string>;

export function ellieBackend(enqueue: EnqueueTurn): Backend {
  return {
    run: async (task, signal, emit) => {
      try {
        const reply = await enqueue({ requestId: `${task.taskId}@${task.revision}`, text: task.objective, signal });
        emit({ kind: "result", text: reply });
      } catch (err) {
        emit({ kind: "error", error: err instanceof Error ? err.message : String(err) });
      }
    },
  };
}
