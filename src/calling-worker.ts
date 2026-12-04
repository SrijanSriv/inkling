import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, getUsers } from "./config.js";
import { Calling } from "./calling.js";
import { callingEnvironment, callingSettings } from "./calling-types.js";
import { TwilioCalls } from "./calling-twilio.js";
import { callingControl, callingServer } from "./calling-server.js";

async function main(): Promise<void> {
  if (!config.callingEnabled) throw new Error("Calling is disabled");
  const settings = callingSettings.parse(callingEnvironment()), dir = path.dirname(settings.socket);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Calling socket needs a private owned directory");
  // A kernel lock survives event-loop stalls. A second worker never shares the ledger or line.
  if (process.env.INKLING_CALLING_LOCKED !== "1") {
    const child = spawn("flock", ["--no-fork", "--nonblock", path.join(dir, "worker.lock"), process.execPath, "--import", "tsx", fileURLToPath(import.meta.url)],
      { stdio: "inherit", env: { ...process.env, INKLING_CALLING_LOCKED: "1" } });
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => child.kill(signal));
    child.on("error", () => { process.exitCode = 1; });
    child.on("exit", code => { process.exitCode = code ?? 1; }); return;
  }
  const provider = new TwilioCalls(settings);
  await provider.check();
  const calls = new Calling(settings, path.join(config.dataDir, "calling.sealed"), provider, actor => getUsers().find(u => u.id === actor && u.owner));
  const publicServer = callingServer(calls, provider);
  if (existsSync(settings.socket)) { if (!lstatSync(settings.socket).isSocket()) throw new Error("Socket path is not a socket"); unlinkSync(settings.socket); }
  const internal = callingControl(calls);
  await new Promise<void>((resolve, reject) => { internal.server.once("error", reject); internal.server.listen(settings.socket, () => { chmodSync(settings.socket, 0o600); resolve(); }); });
  await new Promise<void>((resolve, reject) => { publicServer.server.once("error", reject); publicServer.server.listen(settings.port, settings.host, () => resolve()); });
  let busy = false;
  const tick = setInterval(() => {
    if (busy) return; busy = true;
    void calls.tick().catch(() => {}).finally(() => { busy = false; });
  }, 15000);
  const stop = async () => {
    clearInterval(tick); internal.close();
    await publicServer.close(); try { unlinkSync(settings.socket); } catch {}
    process.exit(0);
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void stop());
  console.info("Calling service ready. Calls require exact private approval.");
}
void main().catch(() => { console.error("Calling service could not start. Check its settings, provider account and private storage. No call was started by setup."); process.exitCode = 1; });
