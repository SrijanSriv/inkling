// ELLIE_LIVE_BACKEND picks where answers come from. A chosen path with missing settings stops startup and names
// them; it never falls back to another backend.
import { existsSync } from "node:fs";
import path from "node:path";
import { deterministicBackend } from "./deterministic-backend.ts";
import { ellieBackend } from "./ellie-backend.ts";
import { piEnqueue } from "./pi-ellie.ts";
import type { Backend } from "./tasks.ts";

export type Env = Record<string, string | undefined>;
export class SetupError extends Error {}

const REPO = path.resolve(import.meta.dirname, "../../..");

/** Settings each path needs; empty when the environment is complete. */
export function missing(kind: string, env: Env): string[] {
  const out: string[] = [];
  const need = (name: string, why: string) => { if (!env[name]?.trim()) out.push(`${name} (${why})`); };
  if (kind === "gemini") {
    if (!env.GEMINI_API_KEY?.trim() && !env.INKLING_GEMINI_API_KEY_FILE?.trim()) out.push("GEMINI_API_KEY or INKLING_GEMINI_API_KEY_FILE (the Gemini key)");
    need("INKLING_SECRET_KEY", "encrypts this path's own data: openssl rand -base64 32");
    need("INKLING_DATA_DIR", "a folder of its own with users.json; never the Pi's data or data/");
    const dir = env.INKLING_DATA_DIR?.trim();
    if (dir) {
      const abs = path.resolve(dir);
      if (abs === path.join(REPO, "data") || abs.startsWith(path.join(REPO, "data") + path.sep)) out.push("INKLING_DATA_DIR must not be the repo's data/ folder");
      else if (!existsSync(path.join(abs, "users.json"))) out.push(`${path.join(abs, "users.json")} (one owner: {"users":[{"id":..,"name":..,"phone":..,"timezone":..,"owner":true}]})`);
    }
    if (env.INKLING_AI_PROVIDER && env.INKLING_AI_PROVIDER !== "gemini") out.push(`INKLING_AI_PROVIDER is ${env.INKLING_AI_PROVIDER}; this path needs gemini`);
  } else if (kind === "ellie") {
    need("ELLIE_LIVE_PI_URL", "the Pi's live-turns address, e.g. http://<pi tailscale ip>:8792");
    need("ELLIE_LIVE_PI_SECRET", "the same value as INKLING_LIVE_SECRET on the Pi");
  }
  return out;
}

export async function chooseBackend(env: Env): Promise<{ backend: Backend; label: string }> {
  const kind = env.ELLIE_LIVE_BACKEND?.trim() || "deterministic";
  if (!["deterministic", "gemini", "ellie"].includes(kind)) throw new SetupError(`ELLIE_LIVE_BACKEND must be deterministic, gemini or ellie, not "${kind}"`);
  const gaps = missing(kind, env);
  if (gaps.length) throw new SetupError(`ELLIE_LIVE_BACKEND=${kind} is missing:\n  - ${gaps.join("\n  - ")}`);
  if (kind === "gemini") {
    env.INKLING_AI_PROVIDER = "gemini";  // read by src/config.ts when it loads, below
    const { loadLocalEllie } = await import("./local-ellie.ts");
    return { backend: ellieBackend(await loadLocalEllie()), label: `gemini (inkling in-process, data in ${path.resolve(env.INKLING_DATA_DIR!)})` };
  }
  if (kind === "ellie") {
    const url = new URL(env.ELLIE_LIVE_PI_URL!);
    const timeoutMs = Number(env.ELLIE_LIVE_PI_TIMEOUT_MS ?? 130_000);
    return { backend: ellieBackend(piEnqueue({ url: url.toString(), secret: env.ELLIE_LIVE_PI_SECRET!, timeoutMs })), label: `ellie (Pi at ${url.host})` };
  }
  const delayMs = Number(env.ELLIE_LIVE_DELAY_MS ?? 3000);
  return { backend: deterministicBackend({ seed: env.ELLIE_LIVE_SEED ?? "live", delayMs }), label: `deterministic, ${delayMs} ms` };
}
