import OpenAI from "openai";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ResponseParams, Responses, ResponseStream } from "./ai.js";
import { config } from "./config.js";
import { log } from "./log.js";

// Gemini's Chat Completions API behind the same Responses interface as every other model.
// The raw assistant message preserves Gemini thought signatures across tool steps, only in RAM.
const RAW = "gemini:";
type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type Completion = OpenAI.Chat.Completions.ChatCompletion;
type Body = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
type Item = { type?: string; role?: string; content?: string | { type: string; text?: string; refusal?: string; image_url?: string | null }[];
  name?: string; arguments?: string; call_id?: string; output?: unknown; encrypted_content?: string | null };

// Node's fetch drops an idle connection after 4 s, and voice turns come further apart: each one paid a new TLS
// connection to Google (about 450 ms on the Pi after 10 s idle, against 90 ms reused, 2026-12-06). The global
// dispatcher (the documented undici symbol) is swapped for one of its own class that keeps connections for
// 5 minutes; Node 20 ships no importable undici, and a fetch of a data: URL creates the dispatcher offline.
const DISPATCHER = Symbol.for("undici.globalDispatcher.1");
function keepConnectionsWarm(): void {
  void fetch("data:,").then(() => {
    const current = (globalThis as Record<symbol, unknown>)[DISPATCHER] as { constructor: new (o: object) => unknown } | undefined;
    if (current) (globalThis as Record<symbol, unknown>)[DISPATCHER] = new current.constructor({ keepAliveTimeout: 300_000, keepAliveMaxTimeout: 600_000 });
  }).catch(() => {});
}

let client: OpenAI | undefined;
function gemini(): OpenAI {
  if (client) return client;
  keepConnectionsWarm();
  const file = process.env.INKLING_GEMINI_API_KEY_FILE;
  const apiKey = process.env.GEMINI_API_KEY?.trim() || (file ? readFileSync(file,"utf8").trim() : "");
  if (!apiKey) throw new Error("Set GEMINI_API_KEY or INKLING_GEMINI_API_KEY_FILE for Gemini.");
  return client = new OpenAI({ baseURL:"https://generativelanguage.googleapis.com/v1beta/openai/", apiKey,
    timeout: 90_000, maxRetries: 0 }); // Quota failures should surface, rather than repeat behind the user's back.
}

function messagesOf(params: ResponseParams): Message[] {
  const messages: Message[] = params.instructions ? [{ role:"system", content:params.instructions }] : [];
  const items: Item[] = typeof params.input === "string" ? [{role:"user",content:params.input}] : (params.input ?? []) as Item[];
  let echoed = false;
  for (const item of items) {
    if (item.type === "reasoning" && item.encrypted_content?.startsWith(RAW)) {
      const raw = JSON.parse(item.encrypted_content.slice(RAW.length)) as Message;
      if (raw.role !== "assistant") throw new Error("Invalid Gemini continuation.");
      messages.push(raw);
      echoed = true;
    } else if (item.type === "function_call_output") {
      messages.push({role:"tool",tool_call_id:item.call_id!,content:typeof item.output === "string" ? item.output : JSON.stringify(item.output)});
    } else if (item.type === "function_call") {
      if (echoed) continue;
      const call: OpenAI.Chat.Completions.ChatCompletionMessageFunctionToolCall = {
        id:item.call_id!,type:"function",function:{name:item.name!,arguments:item.arguments || "{}"},
      };
      const last = messages.at(-1);
      if (last?.role === "assistant") last.tool_calls = [...last.tool_calls ?? [],call];
      else messages.push({role:"assistant",content:null,tool_calls:[call]});
    } else if (item.role) {
      if (item.role === "assistant" && echoed) continue;
      echoed = false;
      const parts = typeof item.content === "string" ? item.content : (item.content ?? []).flatMap((p): OpenAI.Chat.Completions.ChatCompletionContentPart[] => {
        if (p.type === "input_image" && p.image_url) return [{type:"image_url",image_url:{url:p.image_url}}];
        return p.text || p.refusal ? [{type:"text",text:p.text || p.refusal!}] : [];
      });
      if (item.role === "assistant") {
        messages.push({role:"assistant",content:typeof parts === "string" ? parts : parts.flatMap(p=>p.type === "text" ? [p.text] : []).join("\n")});
      } else messages.push({role:"user",content:parts});
    }
  }
  return messages;
}

function bodyOf(params: ResponseParams): Body {
  const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = (params.tools ?? []).map(tool => {
    if (tool.type !== "function") throw new Error("Gemini hosted search is not configured. Use the browser tools or disable INKLING_WEB_SEARCH.");
    return {type:"function",function:{name:tool.name,description:tool.description ?? undefined,parameters:tool.parameters ?? {type:"object",properties:{}}}};
  });
  const effort = params.reasoning?.effort ?? "minimal";
  const format = params.text?.format;
  const choice = params.tool_choice;
  return {
    model:String(params.model), messages:messagesOf(params), max_tokens:params.max_output_tokens ?? 16_384,
    ...(effort && {reasoning_effort: effort === "none" ? "minimal" : effort === "xhigh" ? "high" : effort}),
    ...(tools.length && {tools}),
    ...(typeof choice === "string" && {tool_choice:choice}),
    ...(choice && typeof choice === "object" && choice.type === "function" && {tool_choice:{type:"function" as const,function:{name:choice.name}}}),
    ...(format?.type === "json_schema" && {response_format:{type:"json_schema" as const,json_schema:{name:format.name,schema:format.schema,strict:format.strict ?? undefined}}}),
    ...(format?.type === "json_object" && {response_format:{type:"json_object" as const}}),
    ...(params.temperature != null && {temperature:params.temperature}),
  };
}

function responseOf(completion: Completion): OpenAI.Responses.Response {
  const choice = completion.choices[0];
  if (!choice || !choice.finish_reason) throw new Error("Gemini returned no completed reply.");
  // A truncated tool argument must never reach the executor, even if it happens to be valid JSON.
  if (choice.finish_reason === "length") throw new Error("Gemini's reply exceeded its output limit. Please try a shorter request.");
  const message = choice.message;
  // Do not replay SDK-only fields or null refusal values: Gemini rejects those as message input.
  const carry = {role:"assistant",content:message.content || message.refusal || null,
    ...(message.tool_calls?.length && {tool_calls:message.tool_calls}),
    ...("extra_content" in message && message.extra_content != null && {extra_content:message.extra_content})};
  const output: OpenAI.Responses.ResponseOutputItem[] = [{type:"reasoning",id:`rs_${completion.id}`,summary:[],encrypted_content:RAW+JSON.stringify(carry)}];
  for (const call of message.tool_calls ?? []) {
    if (call.type !== "function") throw new Error("Unsupported Gemini tool call.");
    output.push({type:"function_call",id:call.id,call_id:call.id,name:call.function.name,arguments:call.function.arguments,status:"completed"});
  }
  const text = message.content ?? "";
  if (text || message.refusal) output.push({type:"message",id:`msg_${completion.id}`,role:"assistant",status:"completed",content:message.refusal
    ? [{type:"refusal",refusal:message.refusal}] : [{type:"output_text",text,annotations:[]}]});
  const usage = completion.usage;
  return {
    id:completion.id,object:"response",created_at:completion.created,model:completion.model,status:"completed",
    output,output_text:text,usage:usage ? {input_tokens:usage.prompt_tokens,output_tokens:usage.completion_tokens,total_tokens:usage.total_tokens,
      input_tokens_details:{cached_tokens:usage.prompt_tokens_details?.cached_tokens ?? 0},
      output_tokens_details:{reasoning_tokens:usage.completion_tokens_details?.reasoning_tokens ?? 0}} : undefined,
  } as OpenAI.Responses.Response;
}

// Free keys allow about 15 requests a minute for the whole key, and a voice turn may spend several. The voice app's
// speculative drafts check this before spending one, so they never take the requests real turns need.
const sent: number[] = [];
let coolUntil = 0;
// Free keys also have a daily limit per model (500 requests; "GenerateRequestsPerDayPerProjectPerModel"), and each
// model counts on its own. The voice models are a chain (INKLING_LIVE_MODEL, then INKLING_LIVE_MODELS): one that
// hits its daily limit is skipped until the reset, and the request goes to the next one at once.
const spent = new Map<string, number>();
const chain = () => [config.liveModel, ...config.liveModels].filter((m): m is string => !!m);
/** The first voice model from `model` on that isn't resting after a rate limit; undefined when all are. */
function usable(model: string): string | undefined {
  const list = chain(), from = list.indexOf(model), now = Date.now();
  if (from < 0) return model;
  return list.slice(from).find(m => (spent.get(m) ?? 0) <= now);
}
async function counted<P extends { model?: unknown }, T>(params: P, call: (params: P) => Promise<T>): Promise<T> {
  const asked = String(params.model);
  let model = usable(asked) ?? asked;
  for (;;) {
    sent.push(Date.now());
    try { return await call({ ...params, model }); }
    catch (error) {
      if (!(error instanceof OpenAI.APIError) || error.status !== 429) throw error;
      const said = /retry in ([\d.]+)\s*s/i.exec(error.message)?.[1];
      const ms = said ? Number(said) * 1000 : 60_000;
      // Per-minute limits are per model too: skip this one for the wait it asks, and try the next voice model now.
      spent.set(model, Date.now() + Math.min(ms, 24 * 3_600_000));
      const next = usable(asked);
      log.warn({ model, next: next === model ? undefined : next, resetSeconds: Math.round(ms / 1000), daily: /PerDay/i.test(error.message) }, "gemini rate limit");
      if (next && next !== model) { model = next; continue; }
      coolUntil = Date.now() + Math.min(ms, 600_000);
      throw error;
    }
  }
}
/** Gemini requests in the last minute, and whether a rate limit asked us to wait. */
export function geminiLoad(): { lastMinute: number; cooling: boolean } {
  const now = Date.now();
  while (sent.length && now - sent[0] > 60_000) sent.shift();
  return { lastMinute: sent.length, cooling: now < coolUntil };
}

async function streamed(params: ResponseParams, added: (name: string)=>void,
  text: (event: {delta:string;itemId:string})=>void, options?: {signal?:AbortSignal}): Promise<OpenAI.Responses.Response> {
  // Gemini sometimes omits tool-call indexes. Consume raw chunks instead of the SDK accumulator,
  // using call IDs to join fragments and retaining the provider's signature metadata unchanged.
  // A request that has not started answering in 20 s is dropped and tried once more: a stuck one used to hold the
  // owner's queue for the client's whole 90 s timeout, and every voice turn behind it went unanswered.
  const create = () => {
    const slow = new AbortController(), timer = setTimeout(() => slow.abort(new Error("no response in 20 s")), 20_000);
    const signal = options?.signal ? AbortSignal.any([options.signal, slow.signal]) : slow.signal;
    return counted(params, p => gemini().chat.completions.create({...bodyOf(p),stream:true,stream_options:{include_usage:true}},{...options,signal}))
      .catch(error => { throw slow.signal.aborted && !options?.signal?.aborted ? Object.assign(new Error("Gemini sent nothing in 20 s"), { status: 503 }) : error; })
      .finally(() => clearTimeout(timer));
  };
  const stream = await (async () => {
    try { return await create(); }
    catch (error) {
      const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
      if (status !== 503 || options?.signal?.aborted) throw error;
      await delay(300, undefined, { signal: options?.signal });
      return create();
    }
  })();
  const calls = new Map<number, OpenAI.Chat.Completions.ChatCompletionMessageFunctionToolCall>();
  const byId = new Map<string,number>();
  const announced = new Set<number>();
  const message: Completion["choices"][number]["message"] = {role:"assistant",content:"",refusal:null};
  let id = "", model = String(params.model), created = Math.floor(Date.now()/1000);
  let finish: Completion["choices"][number]["finish_reason"] | undefined;
  let usage: Completion["usage"];
  for await (const chunk of stream) {
    id = chunk.id || id; model = chunk.model || model; created = chunk.created || created;
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;
    const {content,refusal,tool_calls,...extra} = choice.delta;
    Object.assign(message,extra);
    if (content) {message.content = (message.content || "") + content;text({delta:content,itemId:"gemini-visible-answer"});}
    if (refusal) message.refusal = (message.refusal || "") + refusal;
    if ((message.content?.length ?? 0) > 262144) throw new Error("Oversized Gemini reply.");
    for (const part of tool_calls ?? []) {
      let index = part.index;
      if (index == null) {
        if (part.id) index = byId.get(part.id) ?? Math.max(-1,...calls.keys())+1;
        else if (calls.size === 1 && tool_calls?.length === 1) index = [...calls.keys()][0];
        else throw new Error("Gemini returned an ambiguous tool fragment.");
      }
      if (!Number.isInteger(index) || index < 0 || index >= 64) throw new Error("Invalid Gemini tool index.");
      let call = calls.get(index);
      if (!call) { call = {id:"",type:"function",function:{name:"",arguments:""}}; calls.set(index,call); }
      if (part.id) {
        if (byId.has(part.id) && byId.get(part.id) !== index) throw new Error("Gemini changed a tool call index.");
        if (call.id && call.id !== part.id) throw new Error("Gemini changed a tool call ID.");
        call.id = part.id; byId.set(part.id,index);
      }
      const {index:_index,function:fn,id:_id,type,...metadata} = part;
      if (type && type !== "function") throw new Error("Unsupported Gemini tool call.");
      Object.assign(call,metadata);
      if (fn?.name && fn.name !== call.function.name) call.function.name += fn.name;
      if (fn?.arguments) call.function.arguments += fn.arguments;
      if (call.function.arguments.length > 262144) throw new Error("Oversized Gemini tool arguments.");
      if (call.function.name && !announced.has(index)) {announced.add(index);added(call.function.name);}
    }
  }
  if (!finish || !id) throw new Error("Gemini's reply stream ended before completion.");
  if (calls.size) {
    message.tool_calls = [...calls].sort(([a],[b])=>a-b).map(([,call])=>{
      if (!call.id || !call.function.name) throw new Error("Incomplete Gemini tool call.");
      return call;
    });
  }
  return responseOf({id,model,created,object:"chat.completion",choices:[{index:0,message,finish_reason:finish,logprobs:null}],usage});
}

export function geminiResponses(): Responses {
  return {
    create: async (params,options) => responseOf(await counted(params, p => gemini().chat.completions.create(bodyOf(p),options))),
    stream: (params,options): ResponseStream => {
      const listeners: ((event: {item:OpenAI.Responses.ResponseOutputItem})=>void)[] = [];
      const textListeners: ((event: {delta:string;itemId:string})=>void)[] = [];
      let pending: Promise<OpenAI.Responses.Response> | undefined;
      return {
        on: (_event,listener)=>listeners.push(listener),
        onText: listener=>textListeners.push(listener),
        finalResponse: () => pending ??= streamed(params,name=>{
          for (const listener of listeners) listener({item:{type:"function_call",name} as OpenAI.Responses.ResponseFunctionToolCall});
        },event=>{for(const listener of textListeners)listener(event);},options),
      };
    },
  };
}
