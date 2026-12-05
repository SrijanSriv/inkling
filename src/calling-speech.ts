import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "./config.js";
import { transcribeMicrophone } from "./microphone-transcription.js";
import { speechPcm, speechText, synthesizeSpeech, synthesizeSpeechChunks } from "./speech-gateway.js";
import { CallRejected } from "./calling.js";

const exec = promisify(execFile);
export async function localCallReady(): Promise<void> {
  if (!config.whisperUrl || !config.whisperSecret) throw new CallRejected("The local speech gateway is not configured.");
  try {
    await exec("ffmpeg", ["-version"], { timeout: 3000, maxBuffer: 16000 });
    const response = await fetch(new URL("/health", config.whisperUrl), { headers: { authorization: `Bearer ${config.whisperSecret}` }, signal: AbortSignal.timeout(5000) });
    const body: unknown = await response.json();
    if (!response.ok || !body || typeof body !== "object" || !("microphoneReady" in body) || body.microphoneReady !== true) throw new Error();
    const wav = await synthesizeSpeech("Your local voice connection is ready."); wav.fill(0);
  } catch { throw new CallRejected("Local transcription or Kokoro is unavailable. No cloud fallback or call was started."); }
}

export const transcribeCall = (wav: Buffer, signal: AbortSignal) => transcribeMicrophone(wav, AbortSignal.any([signal, AbortSignal.timeout(15000)]));
export async function* synthesizeCall(text: string, signal: AbortSignal): AsyncGenerator<Buffer> {
  const plain = speechText(text);
  if (!plain) throw new Error("Call answer cannot be synthesized faithfully");
  for await (const wav of synthesizeSpeechChunks(plain, signal)) yield speechPcm(wav);
}
