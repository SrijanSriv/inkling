import { createConnection } from "node:net";
import type OpenAI from "openai";
import { config, getUsers } from "./config.js";
import { callReply, type CallCommand, type CallReply } from "./calling-types.js";

export const callingAvailable = () => config.callingEnabled && !!config.callingSocket;
export const callingOwner = (actor: string, chat: string) => actor === chat && !!getUsers().find(u => u.id === actor && u.owner);
export const callingBoundary = (text: string) => /\b(?:yes|cancel|stop)\s+C[1-9]\d*\b|^\s*\/calls\b/i.test(text);
export function callSpeechChoice(words: string): "local" | "cloud" | undefined {
  const text = words.replace(/^\[[^\]\n]{1,160}\]\s*/gm, "").trim();
  if (/\b(?:local|kokoro)(?:\s+(?:speech|voice|flow|audio))?\s*(?:or|and|\/)\s*(?:cloud|twilio)\b|\b(?:cloud|twilio)(?:\s+(?:speech|voice|flow|audio))?\s*(?:or|and|\/)\s*(?:local|kokoro)\b/i.test(text)) return;
  const explicit = (names: string) => new RegExp(`\\b(?:${names})\\s+(?:speech|voice|flow|audio)\\b|\\b(?:using|use|choose|select|pick|prefer)\\s+(?:the\\s+)?(?:${names})\\b|^(?:${names})(?:\\s+(?:please|for (?:this|that|the) call))?[.!?\\s]*$`, "i").test(text);
  const local = explicit("local|kokoro") || /\b(?:with|via)\s+kokoro\b/i.test(text);
  const cloud = explicit("cloud|twilio") || /\b(?:with|via)\s+twilio\b/i.test(text);
  return local === cloud ? undefined : local ? "local" : "cloud";
}

export const callingTools: OpenAI.Responses.FunctionTool[] = [
  { type: "function", name: "prepare_spoken_call", strict: true, description: "Preview a short call to the registered owner that reads an exact message and ends. Use for 'call me and tell me about X', read/say a fact, or a brief spoken update. Write the requested content now as plain speech in text, respecting the requested length. No keypad code, listening, private history or in-call model/tools. Do not use prepare_personal_call for these one-way messages. Later typed yes C-number is required.", parameters: { type: "object", properties: { speech: { type: "string", enum: ["local", "cloud"] }, text: { type: "string", maxLength: 600, description: "Exact complete message to read, without greeting, goodbye, markup or URLs. It is shown in the approval preview." }, max_seconds: { type: "integer", minimum: 30, maximum: 120 } }, required: ["speech", "text", "max_seconds"], additionalProperties: false } },
  { type: "function", name: "prepare_personal_call", strict: true, description: "Preview a personal Ellie voice conversation by calling the registered owner. Use for a two-way personal conversation with the owner. For a short readout such as call me and tell me about India, use prepare_spoken_call instead. Reuses their normal Ellie context only after a fresh WhatsApp code is entered on the call keypad. They must explicitly choose local/Kokoro or cloud/Twilio speech, then type yes C-number later. Never for another person or a task-only call.", parameters: { type: "object", properties: { speech: { type: "string", enum: ["local", "cloud"] }, goal: { type: "string", description: "Conversation topic, or a normal personal voice conversation." }, max_seconds: { type: "integer", minimum: 120, maximum: 600 } }, required: ["speech", "goal", "max_seconds"], additionalProperties: false } },
  { type: "function", name: "prepare_phone_call", strict: true, description: "Show an exact private preview for ONE ordinary phone call. This never dials. The owner must later type yes C-number. Use only for an explicit human calling request; never promise a connected call or completed task.", parameters: { type: "object", properties: { speech: { type: "string", enum: ["local", "cloud"], description: "Must match the owner's explicit local/Kokoro or cloud/Twilio choice in their current request." }, to: { type: "string", description: "Exact E.164 destination, from the conversation or a researched public source." }, goal: { type: "string", description: "The complete bounded purpose and facts the owner permits sharing. No private memory is otherwise supplied to the call." }, max_seconds: { type: "integer", minimum: 30, maximum: 600 } }, required: ["speech", "to", "goal", "max_seconds"], additionalProperties: false } },
  { type: "function", name: "prepare_call_reminder", strict: true, description: "Preview an owner-only PHONE reminder schedule, only when they explicitly ask to be called. Destination is their registered number, never model-chosen. Later typed yes C-number is required. Normal reminders and urgent voice notes stay unchanged.", parameters: { type: "object", properties: { speech: { type: "string", enum: ["local", "cloud"] }, text: { type: "string" }, when: { type: "string", description: "First future YYYY-MM-DDTHH:MM in the owner's timezone." }, repeat: { type: "string", enum: ["none", "daily", "weekdays", "weekly"] }, max_seconds: { type: "integer", minimum: 30, maximum: 120 } }, required: ["speech", "text", "when", "repeat", "max_seconds"], additionalProperties: false } },
  { type: "function", name: "phone_call_status", strict: true, description: "Read saved call requests, schedules and actual provider status. Completion of a phone connection does not prove task success.", parameters: { type: "object", properties: {}, required: [], additionalProperties: false } },
  { type: "function", name: "cancel_phone_call", strict: true, description: "Cancel the owner's C-number call request or reminder schedule, and request ending its exact active call. Never affects unrelated calls.", parameters: { type: "object", properties: { id: { type: "string", pattern: "^C[1-9][0-9]*$" } }, required: ["id"], additionalProperties: false } },
];

export function requestCall(command: CallCommand): Promise<CallReply> {
  if (!callingAvailable()) return Promise.resolve({ ok: false, text: "Phone calling isn't configured yet. An operator needs to connect the calling account, number, public endpoint and voice allowances." });
  return new Promise((resolve, reject) => {
    const socket = createConnection(config.callingSocket!);
    let buffer = "", settled = false;
    const finish = (reply?: CallReply) => {
      if (settled) return; settled = true; clearTimeout(timer); socket.destroy();
      if (reply) resolve(reply);
      else reject(new Error("The calling service didn't return a verified result. An approved call may still be processing; check /calls before making another request."));
    };
    const timer = setTimeout(() => finish(), 20000);
    socket.on("connect", () => socket.write(JSON.stringify(command) + "\n"));
    socket.on("error", () => finish()); socket.on("end", () => finish());
    socket.on("data", data => {
      buffer += data.toString(); if (buffer.length > 128000) { finish(); return; }
      const end = buffer.indexOf("\n"); if (end < 0) return;
      try { finish(callReply.parse(JSON.parse(buffer.slice(0, end)))); } catch { finish(); }
    });
  });
}

export async function callMessage(actor: string, chat: string, text: string, evidence: {
  id: string; at: number; plain: boolean; forwarded: boolean; audio: boolean; private: boolean;
}): Promise<string | undefined> {
  if (!callingBoundary(text)) return;
  if (!callingOwner(actor, chat) || !evidence.private) return "Calling controls are available only to the owner in their private chat.";
  if (/^\/calls(?:\s+status)?$/i.test(text)) return (await requestCall({ action: "status", actor })).text;
  const approval = /^(yes|cancel|stop)\s+(C[1-9]\d*)[.!\s]*$/i.exec(text);
  const resolve = /^\/calls\s+resolve\s+(C[1-9]\d*)\s+not-placed$/i.exec(text);
  if ((!approval && !resolve) || !evidence.plain || evidence.forwarded || evidence.audio) return "Use a direct typed yes C-number or cancel C-number. Call approvals cannot be mixed with edits or other approvals.";
  const id = (approval?.[2] ?? resolve![1]).toUpperCase();
  const command: CallCommand = resolve ? { action: "resolve", actor, id, evidence }
    : approval![1].toLowerCase() === "yes" ? { action: "approve", actor, id, evidence }
    : { action: "cancel", actor, id };
  return (await requestCall(command)).text;
}
