// Task lifecycle between a voice frontend and a slower backend (Ellie).
// Every backend event is tagged with the revision it was started for; anything not matching the task's current
// revision, or arriving after the task ended, is dropped. Speech interruption never reaches this module: only
// cancel() stops work.
import { randomUUID } from "node:crypto";

export type TaskState = "running" | "completed" | "failed" | "cancelled";

export type Task = {
  id: string;
  requestId: string;
  revision: number;
  objective: string;
  instructions: string[];
  state: TaskState;
};

export type BackendEmit =
  | { kind: "partial"; text: string }
  | { kind: "result"; text: string }
  | { kind: "error"; error: string };

export type BackendTask = { taskId: string; revision: number; objective: string };

export interface Backend {
  run(task: BackendTask, signal: AbortSignal, emit: (e: BackendEmit) => void): Promise<void>;
}

export type Delivery = { taskId: string; revision: number; kind: "partial" | "result" | "failed"; text: string };

export type RuntimeEvent =
  | { type: "task.accepted"; taskId: string; revision: number }
  | { type: "task.revised"; taskId: string; revision: number }
  | { type: "task.cancelled"; taskId: string; revision: number }
  | { type: "task.dropped"; taskId: string; revision: number; reason: "stale" | "ended" | "duplicate" }
  | ({ type: "task.delivery" } & Delivery);

export class TaskRuntime {
  private tasks = new Map<string, Task>();
  private byRequest = new Map<string, string>();
  private runs = new Map<string, AbortController>();
  private outbox: Delivery[] = [];

  constructor(private backend: Backend, private onEvent: (e: RuntimeEvent) => void = () => {}) {}

  submit(req: { requestId: string; objective: string }): Task {
    const existing = this.byRequest.get(req.requestId);
    if (existing) return this.tasks.get(existing)!;
    const task: Task = { id: randomUUID(), requestId: req.requestId, revision: 1, objective: req.objective, instructions: [], state: "running" };
    this.tasks.set(task.id, task);
    this.byRequest.set(req.requestId, task.id);
    this.onEvent({ type: "task.accepted", taskId: task.id, revision: 1 });
    this.start(task);
    return task;
  }

  revise(taskId: string, instruction: string): Task {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`unknown task ${taskId}`);
    if (task.state === "cancelled") throw new Error(`task ${taskId} was cancelled`);
    this.runs.get(taskId)?.abort();
    task.revision += 1;
    task.instructions.push(instruction);
    task.state = "running";
    this.outbox = this.outbox.filter((d) => d.taskId !== taskId);
    this.onEvent({ type: "task.revised", taskId, revision: task.revision });
    this.start(task);
    return task;
  }

  cancel(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || task.state !== "running") return false;
    this.runs.get(taskId)?.abort();
    task.state = "cancelled";
    this.outbox = this.outbox.filter((d) => d.taskId !== taskId);
    this.onEvent({ type: "task.cancelled", taskId, revision: task.revision });
    return true;
  }

  get(taskId: string): Task | undefined {
    return this.tasks.get(taskId);
  }

  list(): Task[] {
    return [...this.tasks.values()];
  }

  // Results ready for the frontend to say; each is handed out once.
  take(): Delivery[] {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  private start(task: Task): void {
    const controller = new AbortController();
    this.runs.set(task.id, controller);
    const revision = task.revision;
    const objective = [task.objective, ...task.instructions.map((i) => `Update: ${i}`)].join("\n");
    const emit = (e: BackendEmit) => this.accept(task.id, revision, e);
    this.backend.run({ taskId: task.id, revision, objective }, controller.signal, emit).catch((err: unknown) =>
      emit({ kind: "error", error: err instanceof Error ? err.message : String(err) }),
    );
  }

  private accept(taskId: string, revision: number, e: BackendEmit): void {
    const task = this.tasks.get(taskId)!;
    if (revision !== task.revision) return this.onEvent({ type: "task.dropped", taskId, revision, reason: "stale" });
    if (task.state !== "running") {
      return this.onEvent({ type: "task.dropped", taskId, revision, reason: task.state === "completed" ? "duplicate" : "ended" });
    }
    const delivery: Delivery =
      e.kind === "error" ? { taskId, revision, kind: "failed", text: e.error } : { taskId, revision, kind: e.kind, text: e.text };
    if (e.kind === "result") task.state = "completed";
    if (e.kind === "error") task.state = "failed";
    if (task.state !== "running") this.runs.delete(taskId);
    this.outbox.push(delivery);
    this.onEvent({ type: "task.delivery", ...delivery });
  }
}
