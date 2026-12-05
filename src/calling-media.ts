import { WebSocket, type RawData } from "ws";
import { z } from "zod";
import type { CallAttempt } from "./calling.js";
import type { CallDialogue } from "./calling-dialogue.js";
import { mulawToWav, pcmToMulaw, PhoneVad } from "./calling-audio.js";

const sid = z.string().regex(/^MZ[a-f0-9]{32}$/i);
const counter = z.string().regex(/^(?:0|[1-9]\d{0,9})$/).transform(Number);
const sequenced = { sequenceNumber: counter, streamSid: sid };
const messageSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("connected"), protocol: z.literal("Call"), version: z.literal("1.0.0") }).strict(),
  z.object({ event: z.literal("start"), ...sequenced, start: z.object({
    accountSid: z.string(), callSid: z.string(), streamSid: sid,
    tracks: z.tuple([z.literal("inbound")]),
    mediaFormat: z.object({ encoding: z.literal("audio/x-mulaw"), sampleRate: z.literal(8000), channels: z.literal(1) }).strict(),
    customParameters: z.object({ attempt: z.string() }).strict(),
  }).strict() }).strict(),
  z.object({ event: z.literal("media"), ...sequenced, media: z.object({
    track: z.literal("inbound"), chunk: counter, timestamp: counter, payload: z.string().min(4).max(2136),
  }).strict() }).strict(),
  z.object({ event: z.literal("dtmf"), ...sequenced,
    dtmf: z.object({ track: z.literal("inbound"), digit: z.string().regex(/^[0-9*#]$/) }).strict() }).strict(),
  z.object({ event: z.literal("mark"), ...sequenced, mark: z.object({ name: z.string().regex(/^p\d+-\d+$/).max(40) }).strict() }).strict(),
  z.object({ event: z.literal("stop"), ...sequenced, stop: z.object({ accountSid: z.string(), callSid: z.string() }).strict() }).strict(),
]);

type LocalCallOptions = {
  attempt: CallAttempt;
  accountSid: string;
  connect: (callSid: string, streamSid: string) => void;
  dialogue: () => CallDialogue;
  active: () => boolean;
  finished: (summary: string) => void;
  transcribe: (wav: Buffer, signal: AbortSignal) => Promise<{ text: string; warning?: string }>;
  synthesize: (text: string, signal: AbortSignal) => AsyncIterable<Buffer>;
};
type PendingUtterance = { generation: number; audio: Buffer } | { generation: number; tooLong: true };
type PlaybackMark = { generation: number; resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
const aborted = () => new Error("Telephone audio was interrupted");
const cancelled = (signal: AbortSignal) => { if (signal.aborted) throw aborted(); };

function rawLength(raw: RawData): number {
  return Array.isArray(raw) ? raw.reduce((n, part) => n + part.length, 0) : raw.byteLength;
}
function rawText(raw: RawData): string {
  return Array.isArray(raw) ? Buffer.concat(raw).toString("utf8") : Buffer.isBuffer(raw) ? raw.toString("utf8") : Buffer.from(raw).toString("utf8");
}
function strictMulaw(payload: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload)) throw new Error("Invalid telephone audio");
  const audio = Buffer.from(payload, "base64");
  if (!audio.length || audio.length > 1600 || audio.toString("base64") !== payload) {
    audio.fill(0); throw new Error("Invalid telephone audio");
  }
  return audio;
}
function delay(ms: number, signal: AbortSignal): Promise<void> {
  cancelled(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(aborted()); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Twilio owns telephone delivery; this adapter never invokes a room speaker. */
export function attachLocalCall(ws: WebSocket, options: LocalCallOptions): void {
  const { attempt } = options;
  let phase: "connected" | "start" | "running" | "closed" = "connected";
  let streamSid = "", sequence = 0, mediaChunk = 0, timestampEnd = 0, started = 0;
  let generation = 0, markSerial = 0, lastActivity = Date.now(), speaking = false, working = false;
  let dialogue: CallDialogue | undefined, controller: AbortController | undefined, pending: PendingUtterance | undefined;
  let opening = false, windowAt = Date.now(), windowEvents = 0, windowBytes = 0, windowAudio = 0, totalEvents = 0;
  let digitWindowAt = Date.now(), windowDigits = 0;
  let audioSent = 0, audioAcknowledged = 0, speechInterruptions = 0;
  const digits: string[] = [], marks = new Map<string, PlaybackMark>(), clearedMarks = new Set<string>();
  const finish = (reason = "") => {
    if (phase === "closed") return;
    if (phase === "running" && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ event: "clear", streamSid }), () => {}); } catch { /* The connection may already be gone. */ }
    }
    phase = "closed"; generation++; controller?.abort(); clearTimeout(setupTimer); clearInterval(watchdog);
    clearTimeout(jobTimer); wipePending(); digits.length = 0; vad.close();
    for (const mark of marks.values()) { clearTimeout(mark.timer); mark.reject(aborted()); }
    marks.clear(); clearedMarks.clear();
    let summary = "The local call conversation was not established.";
    try { if (dialogue) summary = dialogue.close(); } catch { summary = "The local call ended without complete conversation notes."; }
    const delivery = `Local audio: ${audioSent} bytes sent; ${audioAcknowledged} playback segments acknowledged; ${speechInterruptions} speech interruptions. Recipient hearing is unverified.`;
    try { options.finished([summary, reason, delivery].filter(Boolean).join(" ").slice(0, 3500)); } catch { /* The owning worker reconciles the carrier separately. */ }
    if (ws.readyState === WebSocket.OPEN) ws.close();
    const terminate = setTimeout(() => { if (ws.readyState !== WebSocket.CLOSED) ws.terminate(); }, 1000); terminate.unref();
  };
  const send = (message: object) => {
    if (phase !== "running" || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 8000) throw new Error("Telephone output is unavailable");
    ws.send(JSON.stringify(message), error => { if (error) finish("Telephone delivery failed."); });
  };
  const wipePending = () => { if (pending && "audio" in pending) pending.audio.fill(0); pending = undefined; };
  const clearPlayback = () => {
    for (const [name, mark] of marks) {
      clearTimeout(mark.timer); clearedMarks.add(name); mark.reject(aborted());
    }
    marks.clear();
    if (clearedMarks.size > 256) throw new Error("Too many outstanding playback acknowledgements");
    send({ event: "clear", streamSid });
  };
  const interrupt = () => {
    if (phase !== "running") return;
    generation++; controller?.abort(); wipePending(); clearPlayback();
    if (speaking) dialogue?.interrupt(); else dialogue?.pause();
    lastActivity = Date.now();
  };
  const vad = new PhoneVad({
    speech: () => { speechInterruptions++; try { interrupt(); } catch { finish("Telephone interruption failed."); } },
    utterance: (audio: Buffer) => {
      if (phase !== "running") { audio.fill(0); return; }
      if (!audio.length || audio.length > 120000 || pending) { audio.fill(0); finish("Telephone speech exceeded its queue limit."); return; }
      pending = { generation, audio }; lastActivity = Date.now(); void drain();
    },
    tooLong: () => {
      if (phase !== "running") return;
      if (pending) { finish("Telephone speech exceeded its queue limit."); return; }
      pending = { generation, tooLong: true }; void drain();
    },
  });
  let jobTimer: ReturnType<typeof setTimeout> | undefined;
  const setupTimer = setTimeout(() => finish("The telephone stream did not finish setup."), 5000);
  const watchdog = setInterval(() => {
    try {
      if (!options.active() || Date.now() > attempt.startedAt + (attempt.maxSeconds + 35) * 1000
        || Date.now() - lastActivity > 45000 || ws.bufferedAmount > 8000) finish("The local call reached its connection or time limit.");
    } catch { finish("The local call was no longer active."); }
  }, 500);

  const acknowledge = (name: string) => {
    if (clearedMarks.delete(name)) return;
    const mark = marks.get(name);
    if (!mark || mark.generation !== generation) throw new Error("Unrecognised playback acknowledgement");
    marks.delete(name); clearTimeout(mark.timer); lastActivity = Date.now(); mark.resolve();
    audioAcknowledged++;
  };
  const playSegment = async (audio: Buffer, current: number, signal: AbortSignal) => {
    cancelled(signal);
    if (generation !== current) throw aborted();
    for (let offset = 0; offset < audio.length; offset += 160) {
      cancelled(signal);
      if (generation !== current) throw aborted();
      const frame = audio.subarray(offset, offset + 160);
      send({ event: "media", streamSid, media: { payload: frame.toString("base64") } });
      audioSent += frame.length;
      await delay(frame.length / 8, signal);
    }
    cancelled(signal);
    if (generation !== current) throw aborted();
    const name = `p${current}-${++markSerial}`;
    const heard = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { marks.delete(name); reject(new Error("Telephone playback was not acknowledged")); }, 2500);
      marks.set(name, { generation: current, resolve, reject, timer });
      try { send({ event: "mark", streamSid, mark: { name } }); }
      catch (error) { marks.delete(name); clearTimeout(timer); reject(error); }
    });
    void heard.catch(() => {});
    return { heard };
  };
  const speak = async (text: string, current: number, signal: AbortSignal) => {
    if (!text.trim() || text.length > 1600) throw new Error("Invalid telephone reply");
    speaking = true;
    let total = 0, tail = Buffer.alloc(0);
    const ahead: Promise<void>[] = [];
    const segment = async (audio: Buffer) => {
      const { heard } = await playSegment(audio, current, signal); ahead.push(heard);
      if (ahead.length >= 3) await ahead.shift();
    };
    try {
      for await (const pcm of options.synthesize(text, signal)) {
        cancelled(signal);
        if (generation !== current) throw aborted();
        if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > 2160000 || (total += pcm.length) > 2160000) {
          if (Buffer.isBuffer(pcm)) pcm.fill(0);
          throw new Error("Local telephone synthesis exceeded its audio limit");
        }
        const encoded = await pcmToMulaw(pcm, signal).finally(() => pcm.fill(0));
        try {
          cancelled(signal);
          if (generation !== current) throw aborted();
          const audio = Buffer.concat([tail, encoded]); tail.fill(0); tail = Buffer.alloc(0);
          try {
            let offset = 0;
            for (; offset + 1600 <= audio.length; offset += 1600) await segment(audio.subarray(offset, offset + 1600));
            tail = Buffer.from(audio.subarray(offset));
          } finally { audio.fill(0); }
        } finally { encoded.fill(0); }
      }
      cancelled(signal);
      if (!total || generation !== current) throw new Error("Local telephone synthesis did not complete");
      if (tail.length) await segment(tail);
      await Promise.all(ahead);
    } finally { speaking = false; tail.fill(0); }
  };
  async function drain(): Promise<void> {
    if (working || phase !== "running" || !dialogue) return;
    working = true;
    try {
      while (phase === "running" && (opening || digits.length || pending)) {
        const current = generation, signal = (controller = new AbortController()).signal;
        jobTimer = setTimeout(() => finish("Local speech did not complete within the telephone deadline."), 75000);
        try {
          if (opening) {
            opening = false; await speak(attempt.opening, current, signal);
            if (attempt.kind === "announcement") { finish("The carrier acknowledged playback of the approved message."); return; }
            continue;
          }
          const digit = digits.shift();
          const utterance = digit === undefined ? pending : undefined;
          if (utterance) pending = undefined;
          let turn;
          if (digit !== undefined) turn = await dialogue.digit(digit);
          else if (utterance && "tooLong" in utterance) {
            if (utterance.generation !== current) continue;
            await speak("Please say that again in a shorter sentence.", current, signal); continue;
          } else if (utterance) {
            let transcript: Awaited<ReturnType<LocalCallOptions["transcribe"]>>;
            try {
              if (utterance.generation !== current) continue;
              const wav = await mulawToWav(utterance.audio, signal);
              try { cancelled(signal); transcript = await options.transcribe(wav, signal); } finally { wav.fill(0); }
            } finally { utterance.audio.fill(0); }
            cancelled(signal);
            if (generation !== current) continue;
            if (!transcript.text.trim()) continue;
            if (transcript.text.length > 5000 || (transcript.warning?.length ?? 0) > 2000) throw new Error("Invalid telephone transcript");
            turn = await dialogue.prompt(transcript.text, transcript.warning);
          }
          cancelled(signal);
          if (generation !== current || !turn) continue;
          await speak(turn.say, current, signal);
          if (turn.end && generation === current) { finish(); return; }
        } catch {
          if (!signal.aborted) { finish("The local telephone conversation could not continue."); return; }
        } finally { clearTimeout(jobTimer); jobTimer = undefined; }
      }
    } finally { working = false; }
  }

  const onMessage = (raw: RawData, binary: boolean) => {
    if (phase === "closed") return;
    try {
      const now = Date.now(), bytes = rawLength(raw);
      if (now - windowAt >= 1000) { windowAt = now; windowEvents = 0; windowBytes = 0; windowAudio = 0; }
      if (binary || bytes > 16000 || ++windowEvents > 200 || (windowBytes += bytes) > 96000
        || ++totalEvents > (attempt.maxSeconds + 35) * 150 + 100 || !options.active()) throw new Error("Telephone input exceeded its limit");
      const message = messageSchema.parse(JSON.parse(rawText(raw)));
      if (message.event === "connected") {
        if (phase !== "connected") throw new Error("Duplicate telephone connection");
        phase = "start"; return;
      }
      if (message.sequenceNumber !== sequence + 1) throw new Error("Out-of-order telephone event");
      sequence = message.sequenceNumber;
      if (message.event === "start") {
        if (phase !== "start" || message.start.accountSid !== options.accountSid
          || !("sid" in attempt.progress) || message.start.callSid !== attempt.progress.sid
          || message.start.streamSid !== message.streamSid || message.start.customParameters.attempt !== attempt.nonce) throw new Error("Mismatched telephone stream");
        options.connect(message.start.callSid, message.streamSid);
        streamSid = message.streamSid; started = lastActivity = now; phase = "running";
        clearTimeout(setupTimer); dialogue = options.dialogue(); opening = true; void drain(); return;
      }
      if (phase !== "running" || message.streamSid !== streamSid) throw new Error("Telephone stream is not established");
      switch (message.event) {
        case "media": {
          const audio = strictMulaw(message.media.payload);
          try {
            const timestamp = message.media.timestamp, gap = timestamp - timestampEnd;
            if (message.media.chunk !== mediaChunk + 1 || gap < -1 || gap > (mediaChunk ? 80 : 1000) || timestamp > now - started + 2000
              || (windowAudio += audio.length) > 24000) throw new Error("Discontinuous telephone audio");
            mediaChunk = message.media.chunk; timestampEnd = timestamp + audio.length / 8;
            if (dialogue?.acceptsSpeech()) vad.push(audio);
          } finally { audio.fill(0); }
          return;
        }
        case "mark": acknowledge(message.mark.name); return;
        case "dtmf": {
          if (attempt.kind === "announcement") return;
          if (now - digitWindowAt >= 1000) { digitWindowAt = now; windowDigits = 0; }
          if (++windowDigits > 12 || digits.length >= 16) throw new Error("Telephone keypad exceeded its limit");
          interrupt(); vad.reset(); digits.push(message.dtmf.digit); void drain(); return;
        }
        case "stop":
          if (message.stop.accountSid !== options.accountSid || !("sid" in attempt.progress) || message.stop.callSid !== attempt.progress.sid) throw new Error("Mismatched telephone stop");
          finish(); return;
      }
    } catch { finish("The telephone media stream failed validation."); }
  };
  ws.on("message", onMessage);
  ws.on("close", () => finish());
  ws.on("error", () => finish("The telephone connection failed."));
}
