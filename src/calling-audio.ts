import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

const FRAME_BYTES = 160;
const PREROLL_FRAMES = 10;
const ONSET_FRAMES = 6;
const END_FRAMES = 35;
const MIN_VOICED_FRAMES = 15;
const MAX_MULAW = 8_000 * 15;
const MAX_PCM = 24_000 * 2 * 45;
const MAX_PUSH = 8_000;
const CODEC_TIMEOUT = 5_000;

type Encoding = "mulaw" | "s16le";

/** Only fixed raw formats cross these pipes; ffmpeg cannot open a supplied path or URL. */
function convert(input: Buffer, format: Encoding, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const incoming = format === "mulaw";
  if (!Buffer.isBuffer(input) || !input.length || input.length > (incoming ? MAX_MULAW : MAX_PCM)
    || (!incoming && input.length % 2)) throw new Error("Invalid phone audio size");
  const samples = incoming ? input.length * 2 : Math.ceil(input.length / 6);
  const output = Buffer.alloc(samples * (incoming ? 2 : 1));
  const copy = Buffer.from(input);
  const rate = incoming ? 16_000 : 8_000;

  return new Promise((resolve, reject) => {
    // Padding lets the resampler flush even a very short clip. Trim after resampling, never drop samples.
    const args = ["-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "1", "-filter_threads", "1",
      "-protocol_whitelist", "pipe", "-f", format, "-ar", incoming ? "8000" : "24000", "-ac", "1", "-i", "pipe:0",
      "-map", "0:a:0", "-af", `apad=pad_len=192,aresample=${rate}:filter_size=32,atrim=end_sample=${samples}`,
      "-ar", String(rate), "-ac", "1", "-c:a", incoming ? "pcm_s16le" : "pcm_mulaw", "-f", incoming ? "s16le" : "mulaw", "pipe:1"];
    let child: ChildProcessWithoutNullStreams;
    try { child = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); }
    catch { copy.fill(0); output.fill(0); reject(new Error("Phone audio converter unavailable")); return; }
    const stdin = child.stdin, stdout = child.stdout, stderr = child.stderr;
    let size = 0, diagnostics = 0, finished = false, failure: Error | undefined;
    const stop = (error: Error) => {
      if (finished) return;
      failure ??= error;
      stdin.destroy();
      copy.fill(0);
      output.fill(0);
      child.kill("SIGKILL");
    };
    const abort = () => stop(new Error("Phone audio conversion aborted"));
    const timer = setTimeout(() => stop(new Error("Phone audio conversion timed out")), CODEC_TIMEOUT);
    timer.unref();
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", () => stop(new Error("Phone audio converter unavailable")));
    stdin.on("error", () => stop(new Error("Phone audio conversion failed")));
    stdout.on("error", () => stop(new Error("Phone audio conversion failed")));
    stderr.on("error", () => stop(new Error("Phone audio conversion failed")));
    stdout.on("data", (chunk: Buffer) => {
      if (!failure && size + chunk.length <= output.length) { chunk.copy(output, size); size += chunk.length; }
      else if (!failure) stop(new Error("Phone audio converter output exceeded its bound"));
      chunk.fill(0);
    });
    stderr.on("data", (chunk: Buffer) => {
      diagnostics += chunk.length;
      chunk.fill(0);
      if (diagnostics > 16_384) stop(new Error("Phone audio converter diagnostics exceeded their bound"));
    });
    child.once("close", code => {
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      stdin.destroy(); stdout.destroy(); stderr.destroy(); copy.fill(0);
      if (failure || signal.aborted || code !== 0 || size !== output.length) {
        output.fill(0);
        reject(failure ?? new Error(signal.aborted ? "Phone audio conversion aborted" : "Phone audio conversion failed"));
      } else resolve(output);
    });
    if (signal.aborted) abort();
    else stdin.end(copy, () => copy.fill(0));
  });
}

/** Caller owns both input and returned WAV; all converter scratch audio is wiped. */
export async function mulawToWav(mulaw: Buffer, signal: AbortSignal): Promise<Buffer> {
  const pcm = await convert(mulaw, "mulaw", signal);
  try {
    signal.throwIfAborted();
    const wav = Buffer.alloc(44 + pcm.length);
    wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write("data", 36); wav.writeUInt32LE(pcm.length, 40); pcm.copy(wav, 44);
    return wav;
  } finally { pcm.fill(0); }
}

/** 24 kHz mono PCM16 in, anti-aliased 8 kHz raw G.711 μ-law out. No container header. */
export async function pcmToMulaw(pcm24k: Buffer, signal: AbortSignal): Promise<Buffer> {
  return convert(pcm24k, "s16le", signal);
}

function energy(frame: Buffer): number {
  let sum = 0;
  for (const byte of frame) {
    const value = ~byte & 255;
    const magnitude = (((value & 15) << 3) + 132) << ((value >> 4) & 7);
    const sample = value & 128 ? 132 - magnitude : magnitude - 132;
    sum += sample * sample;
  }
  return Math.sqrt(sum / FRAME_BYTES);
}

type VadState =
  | { kind: "idle"; onset: number }
  | { kind: "active"; quiet: number; voiced: number }
  | { kind: "discard"; quiet: number }
  | { kind: "closed" };
type VadCallbacks = { speech: () => void; utterance: (mulaw: Buffer) => void; tooLong: () => void };

/** An energy gate, not a speech classifier. Missing/overlong input must never become a partial instruction. */
export class PhoneVad {
  private readonly audio = Buffer.alloc(MAX_MULAW);
  private state: VadState = { kind: "idle", onset: 0 };
  private used = 0;
  private pending = 0;
  private noise = 100;
  private pushing = false;

  constructor(private readonly callbacks: VadCallbacks) {}

  push(buffer: Buffer): void {
    if (this.state.kind === "closed") throw new Error("Phone VAD is closed");
    if (this.pushing || !Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_PUSH) {
      this.reset(); throw new Error("Invalid phone VAD audio chunk");
    }
    this.pushing = true;
    try {
      for (let at = 0; at < buffer.length && !this.isClosed();) {
        const count = Math.min(FRAME_BYTES - this.pending, buffer.length - at);
        buffer.copy(this.audio, this.used + this.pending, at, at + count);
        this.pending += count; at += count;
        if (this.pending === FRAME_BYTES) {
          const rms = energy(this.audio.subarray(this.used, this.used + FRAME_BYTES));
          this.used += FRAME_BYTES; this.pending = 0;
          this.frame(rms);
        }
      }
    } catch (error) { this.reset(); throw error; }
    finally { this.pushing = false; }
  }

  reset(): void {
    this.wipe(); this.noise = 100;
    if (this.state.kind !== "closed") this.state = { kind: "idle", onset: 0 };
  }

  close(): void { this.wipe(); this.state = { kind: "closed" }; }

  private isClosed(): boolean { return this.state.kind === "closed"; }

  private wipe(): void { this.audio.fill(0); this.used = 0; this.pending = 0; }

  private frame(rms: number): void {
    switch (this.state.kind) {
      case "idle": {
        const active = rms >= Math.max(450, this.noise * 3.5);
        if (!active) this.noise = Math.max(20, Math.min(1_000, this.noise * 0.95 + rms * 0.05));
        const onset = active ? this.state.onset + 1 : 0;
        const keep = (PREROLL_FRAMES + ONSET_FRAMES) * FRAME_BYTES;
        if (this.used > keep) {
          this.audio.copyWithin(0, this.used - keep, this.used);
          this.audio.fill(0, keep, this.used); this.used = keep;
        }
        if (onset === ONSET_FRAMES) {
          this.state = { kind: "active", quiet: 0, voiced: onset };
          this.callbacks.speech();
        } else this.state = { kind: "idle", onset };
        return;
      }
      case "active": {
        const active = rms >= Math.max(300, this.noise * 2);
        this.state.quiet = active ? 0 : this.state.quiet + 1;
        if (active) this.state.voiced++;
        if (this.state.quiet >= END_FRAMES) {
          const utterance = this.state.voiced >= MIN_VOICED_FRAMES ? Buffer.from(this.audio.subarray(0, this.used)) : undefined;
          this.wipe(); this.state = { kind: "idle", onset: 0 };
          if (utterance) {
            try { this.callbacks.utterance(utterance); }
            catch (error) { utterance.fill(0); throw error; }
          }
        } else if (this.used === MAX_MULAW) {
          this.wipe(); this.state = { kind: "discard", quiet: 0 };
          this.callbacks.tooLong();
        }
        return;
      }
      case "discard":
        this.state.quiet = rms < Math.max(300, this.noise * 2) ? this.state.quiet + 1 : 0;
        this.wipe();
        if (this.state.quiet >= END_FRAMES) this.state = { kind: "idle", onset: 0 };
        return;
      case "closed": return;
      default: { const exhaustive: never = this.state; return exhaustive; }
    }
  }
}
