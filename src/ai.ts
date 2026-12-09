import OpenAI from "openai";
import { log } from "./log.js";
import { claudeResponses } from "./claude.js";
import { geminiResponses } from "./gemini.js";
import { config } from "./config.js";

// The models. By default (and recommended): GPT models on Azure AI Foundry, through Azure's OpenAI-compatible v1
// endpoint. Or OpenAI directly, Claude (Anthropic), or any server that speaks OpenAI's Responses API
// (INKLING_AI_PROVIDER). Clients are made on first use, so inkling can start (and link WhatsApp) before the models
// are set up.

let client: OpenAI | undefined;

const azureKeys = () => Boolean(process.env.AZURE_AI_RESOURCE && process.env.AZURE_AI_API_KEY);

/** The SDK client for providers with native Responses APIs. Claude and Gemini use their adapters. */
export function ai(): OpenAI {
  if (client) return client;
  if (config.provider === "azure") {
    if (!azureKeys()) throw new Error("Set AZURE_AI_RESOURCE and AZURE_AI_API_KEY in .env (or choose another INKLING_AI_PROVIDER)");
    client = new OpenAI({ baseURL: `https://${process.env.AZURE_AI_RESOURCE}.openai.azure.com/openai/v1/`, apiKey: process.env.AZURE_AI_API_KEY });
  } else if (config.provider === "openai") {
    if (!process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY in .env");
    client = new OpenAI(); // reads OPENAI_API_KEY, and OPENAI_BASE_URL if set
  } else if (config.provider === "compatible") {
    const baseURL = process.env.INKLING_AI_BASE_URL;
    if (!baseURL) throw new Error("Set INKLING_AI_BASE_URL (and INKLING_AI_API_KEY if it needs one) in .env");
    client = new OpenAI({ baseURL, apiKey: process.env.INKLING_AI_API_KEY || "none" });
  } else {
    throw new Error("This provider goes through responses(), not the OpenAI client");
  }
  return client;
}

/** The slice of OpenAI's Responses API inkling uses: one response, or a streamed one with tool-start events. */
export type ResponseParams = Omit<OpenAI.Responses.ResponseCreateParamsNonStreaming, "stream">;
export interface ResponseStream {
  on(event: "response.output_item.added", listener: (event: { item: OpenAI.Responses.ResponseOutputItem }) => void): unknown;
  /** Provisional visible text only. Adapters without this hook use the complete-answer path. */
  onText?(listener: (event: { delta: string; itemId: string }) => void): unknown;
  finalResponse(): Promise<OpenAI.Responses.Response>;
}
export interface Responses {
  create(params: ResponseParams, options?: { timeout?: number; maxRetries?: number; signal?: AbortSignal }): Promise<OpenAI.Responses.Response>;
  stream(params: ResponseParams, options?: { signal?: AbortSignal }): ResponseStream;
}

/** Messages in OpenAI's shorthand carry no `type`; llama.cpp's server refuses an input item without one ("Cannot
 * determine type of 'item'"), and OpenAI accepts it either way. */
export function typedInput<T extends { input?: ResponseParams["input"] }>(params: T): T {
  if (!Array.isArray(params.input)) return params;
  return { ...params, input: params.input.map(i => "role" in i && !("type" in i && i.type) ? { ...i, type: "message" } : i) };
}

/**
 * A streamed response read event by event, for servers that only resemble OpenAI's stream. llama.cpp's events leave
 * out the `output` and `output_index` the SDK's stream helper builds on ("snapshot.output is not iterable"), but its
 * response.completed carries the whole response, so the answer is taken from there.
 */
export function plainStream(client: OpenAI, params: ResponseParams, options?: { signal?: AbortSignal }): ResponseStream {
  const items: Array<(e: { item: OpenAI.Responses.ResponseOutputItem }) => void> = [];
  const texts: Array<(e: { delta: string; itemId: string }) => void> = [];
  const done = (async () => {
    const events = await client.responses.create({ ...typedInput(params), stream: true }, options);
    let final: OpenAI.Responses.Response | undefined;
    for await (const e of events) {
      if (e.type === "response.output_item.added") for (const l of items) l(e);
      else if (e.type === "response.output_text.delta") for (const l of texts) l({ delta: e.delta, itemId: e.item_id });
      else if (e.type === "response.completed") final = e.response;
      else if (e.type === "response.failed" || e.type === "error") throw new Error(`model stream failed: ${JSON.stringify(e).slice(0, 300)}`);
    }
    if (!final) throw new Error("model stream ended without response.completed");
    const text = final.output.flatMap(o => o.type === "message" ? o.content : []).map(c => c.type === "output_text" ? c.text : "").join("");
    return Object.assign(final, { output_text: text });
  })();
  done.catch(() => {});  // the caller's finalResponse() sees the failure
  return {
    on: (_event, listener) => items.push(listener),
    onText: listener => texts.push(listener),
    finalResponse: () => done,
  };
}

/** One model interface: Claude and Gemini are translated by their adapters; the others speak it natively. */
export function responses(): Responses {
  if (config.provider === "anthropic") return claudeResponses();
  if (config.provider === "gemini") return geminiResponses();
  return {
    create: (params, options) => ai().responses.create({ ...typedInput(params), stream: false }, options),
    stream: (params, options) => {
      if (config.provider === "compatible") return plainStream(ai(), params, options);
      const stream = ai().responses.stream(typedInput(params) as OpenAI.Responses.ResponseCreateParamsStreaming, options);
      return {
        on: (event, listener) => stream.on(event, listener),
        onText: listener => stream.on("response.output_text.delta", event => listener({delta:event.delta,itemId:event.item_id})),
        finalResponse: () => stream.finalResponse(),
      };
    },
  };
}

let localClient: OpenAI | undefined;
export const localOn = () => Boolean(config.liveLocalUrl && config.liveLocalModel);
/**
 * A voice turn's conversation-only step on the local model (INKLING_LIVE_LOCAL_*), with `main` as its backup, started
 * when the local one fails or has sent nothing after INKLING_LIVE_LOCAL_AFTER_MS. The local server gets a plain
 * request: no tools (this step has none) and no provider extras. `won` hears which answered (0 local, 1 main).
 */
const local = () => localClient ??= new OpenAI({ baseURL: config.liveLocalUrl, apiKey: process.env.INKLING_LIVE_LOCAL_API_KEY || "none", maxRetries: 0, timeout: 60_000 });

/** Has the local server read a prompt into its cache without answering it. The next request that starts the same way
 * only reads what follows: on a slow GPU (about 120 tokens a second) that is most of its wait. The server has one
 * slot, so one warm runs at a time; a warm asked for meanwhile replaces any waiting one and runs next (the phone sends
 * the words heard so far about once a second, and only the newest matter). An answer cancels both (`stopWarm`). */
type WarmParams = Pick<ResponseParams, "instructions" | "input">;
let warming: AbortController | undefined, nextWarm: { params: WarmParams; upTo?: string } | undefined;
/** With `upTo`, the prompt is read only up to the end of that text (the next message's start, or the words heard so
 * far), with nothing after it. A hybrid model like Qwen3.5 can only go back to a saved state, and llama.cpp saves one
 * 4 tokens before a prompt's end: ending on the words puts it just before the words the answer adds (the answer then
 * read 8-10 tokens, 0.15 s, against 39, 0.36 s, in a test on the GTX 1650, 2026-12-09). Needs --checkpoint-min-step 1
 * on the server, or llama.cpp drops that state for being too close to the last message's start. */
export function warmLocal(params: WarmParams, upTo?: string): void {
  if (!localOn()) return;
  if (warming) { nextWarm = { params, upTo }; return; }
  const control = warming = new AbortController();
  (upTo ? readUpTo(params, upTo, control.signal)
    : local().responses.create(typedInput({ model: config.liveLocalModel!, instructions: params.instructions, input: params.input, max_output_tokens: 1 }), { signal: control.signal }))
    .catch(() => {})
    .finally(() => {
      if (warming !== control) return;
      warming = undefined;
      const next = nextWarm;
      nextWarm = undefined;
      if (next) warmLocal(next.params, next.upTo);
    });
}

/** llama.cpp's own endpoints: the chat template applied to the same messages its Responses API makes, cut after
 * `upTo`, then read as a plain completion of one token. */
async function readUpTo(params: WarmParams, upTo: string, signal: AbortSignal): Promise<void> {
  const base = config.liveLocalUrl!.replace(/\/v1\/?$/, "");
  const headers = { "content-type": "application/json", authorization: `Bearer ${process.env.INKLING_LIVE_LOCAL_API_KEY || "none"}` };
  const text = (c: unknown) => typeof c === "string" ? c
    : Array.isArray(c) ? c.map(p => p && typeof p === "object" && "text" in p ? String(p.text) : "").join("") : "";
  const messages = [
    ...(params.instructions ? [{ role: "system", content: params.instructions }] : []),
    ...(Array.isArray(params.input) ? params.input : []).flatMap(i => "role" in i && "content" in i ? [{ role: i.role, content: text(i.content) }] : []),
  ];
  const applied = await fetch(`${base}/apply-template`, { method: "POST", headers, body: JSON.stringify({ messages }), signal });
  if (!applied.ok) throw new Error(`apply-template ${applied.status}`);
  const prompt = String(((await applied.json()) as { prompt?: unknown }).prompt ?? "");
  const end = prompt.lastIndexOf(upTo);
  if (end < 0) throw new Error("warm text not in the prompt");
  const done = await fetch(`${base}/completion`, { method: "POST", headers, signal,
    body: JSON.stringify({ prompt: prompt.slice(0, end + upTo.length), n_predict: 1, cache_prompt: true }) });
  if (!done.ok) throw new Error(`completion ${done.status}`);
  await done.arrayBuffer();
}
function stopWarm(): void {
  nextWarm = undefined;
  warming?.abort();
  warming = undefined;
}

export function localFirst(params: ResponseParams, main: (signal: AbortSignal) => ResponseStream, signal?: AbortSignal, won?: (i: number) => void): ResponseStream {
  // The answer must not queue behind a read-ahead of words that are already in its own prompt.
  stopWarm();
  const client = local();
  const first = (s: AbortSignal) => {
    const control = new AbortController();
    s.addEventListener("abort", () => control.abort(), { once: true });
    return screened(plainStream(client, {
      model: config.liveLocalModel!, instructions: params.instructions, input: params.input, max_output_tokens: params.max_output_tokens,
    }, { signal: control.signal }), control);
  };
  return hedgedStream(first, config.liveLocalAfterMs, signal, { second: main, retryOn: () => true, won });
}

// Notes to itself instead of an answer: on the phone eval (2026-12-07) Qwen3.5 4B, given the fragment "Any", began
// "You are Ellie. The user is saying..." and the phone spoke it.
const NOTES = /^\W*(?:you are \w+\b|the (?:user|person)\b|user\s*:|(?:okay|ok|so|hmm|alright)\W+(?:so\W+)?the (?:user|person)\b|let me (?:think|analy[sz]e)\b|thinking\b|<think|analysis\b|response\s*:|reply\s*:)/i;

/** A local stream that sends nothing until its opening reads as an answer; notes fail it so the main provider answers. */
function screened(stream: ResponseStream, control: AbortController): ResponseStream {
  type ItemListener = Parameters<ResponseStream["on"]>[1];
  type TextEvent = { delta: string; itemId: string };
  const items: ItemListener[] = [], texts: Array<(e: TextEvent) => void> = [];
  const heldItems: Parameters<ItemListener>[0][] = [], heldTexts: TextEvent[] = [];
  let opening = "", open = false, refused = false;
  const release = () => {
    open = true;
    for (const e of heldItems) for (const l of items) l(e);
    for (const e of heldTexts) for (const l of texts) l(e);
  };
  const check = (final: boolean) => {
    if (open || refused) return;
    if (NOTES.test(opening)) { refused = true; control.abort(); return; }
    if (final || opening.length >= 40 || /[.!?]\s/.test(opening)) release();
  };
  stream.on("response.output_item.added", e => { if (open) for (const l of items) l(e); else heldItems.push(e); });
  stream.onText?.(e => {
    if (open) { for (const l of texts) l(e); return; }
    heldTexts.push(e);
    opening += e.delta;
    check(false);
  });
  const done = stream.finalResponse().then(r => {
    opening ||= r.output_text;
    check(true);
    if (refused) throw new Error("local model wrote notes, not an answer");
    return r;
  }, err => { throw refused ? new Error("local model wrote notes, not an answer") : err; });
  done.catch(() => {});
  return {
    on: (_event, listener) => items.push(listener),
    onText: listener => texts.push(listener),
    finalResponse: () => done,
  };
}

/**
 * A second identical request when the first has sent nothing after `hedgeMs`; whichever sends something first
 * wins and the other is cancelled. Hosted models have long tails (3.1 Flash-Lite: 0.7 to 3.6 s to first words on the
 * Pi), and a voice turn waits on the tail. Only the winner's events reach the listeners, and tool calls run only
 * after finalResponse, so the cancelled request never acts. A failure before the hedge starts is not retried.
 */
export function hedgedStream(start: (signal: AbortSignal) => ResponseStream, hedgeMs: number, outer?: AbortSignal,
  // A different second request (another provider), started at once when the first fails with `retryOn`; `won` names
  // which one is being heard (0 the first, 1 the second).
  o: { second?: (signal: AbortSignal) => ResponseStream; retryOn?: (err: unknown) => boolean; won?: (i: number) => void } = {}): ResponseStream {
  type ItemListener = Parameters<ResponseStream["on"]>[1];
  type TextListener = Parameters<NonNullable<ResponseStream["onText"]>>[0];
  const items: ItemListener[] = [], texts: TextListener[] = [];
  let pending: Promise<OpenAI.Responses.Response> | undefined;
  const run = () => new Promise<OpenAI.Responses.Response>((resolve, reject) => {
    let winner: number | undefined, failed = 0, firstError: unknown;
    const controls: AbortController[] = [];
    const claim = (i: number) => {
      if (winner === undefined) {
        winner = i;
        clearTimeout(timer);
        controls.forEach((c, j) => { if (j !== i) c.abort(); });
        if (i > 0) log.info({ hedgeMs }, "hedged model call won");
        o.won?.(i);
      }
      return winner === i;
    };
    const launch = (i: number) => {
      const control = new AbortController();
      controls[i] = control;
      if (outer?.aborted) control.abort();
      outer?.addEventListener("abort", () => control.abort(), { once: true });
      const s = (i === 1 && o.second ? o.second : start)(control.signal);
      s.on("response.output_item.added", e => { if (claim(i)) for (const l of items) l(e); });
      s.onText?.(e => { if (claim(i)) for (const l of texts) l(e); });
      s.finalResponse().then(r => { if (claim(i)) resolve(r); }, err => {
        if (winner === i) return reject(err);
        if (winner !== undefined) return;
        failed++;
        firstError ??= err;
        if (controls.length === 1 && o.retryOn?.(err) && !outer?.aborted) { clearTimeout(timer); launch(1); }
        else if (controls.length === 1) { clearTimeout(timer); reject(err); }
        else if (failed === 2) reject(firstError);
      });
    };
    // 0 or less: no second request on a timer, only after a failure `retryOn` accepts.
    const timer = hedgeMs > 0 ? setTimeout(() => { if (winner === undefined && failed === 0) launch(1); }, Math.min(hedgeMs, 600_000)) : undefined;
    launch(0);
  });
  return {
    on: (_event, listener) => items.push(listener),
    onText: listener => texts.push(listener),
    finalResponse: () => pending ??= run(),
  };
}

/** Azure, OpenAI and Claude understand the whole request; compatible servers get plain requests unless opted in. */
export const fullApi = () => !["compatible", "gemini"].includes(config.provider);

/**
 * The provider-specific parts of a request, where supported: reasoning effort, encrypted reasoning carried between
 * tool steps (`carry`, needed with store: false), web search sources, a prompt cache key and short replies.
 * Compatible reasoning is a narrow explicit opt-in; it never enables the other provider extras.
 */
export function tuned(
  effort: OpenAI.ReasoningEffort,
  o: { carry?: boolean; sources?: boolean; cacheKey?: string; terse?: boolean; compatibleReasoning?: boolean } = {},
): Partial<Pick<ResponseParams, "reasoning" | "include" | "prompt_cache_key" | "text">> {
  if (config.provider === "gemini") return { reasoning: { effort } };
  if (!fullApi()) return o.compatibleReasoning ? { reasoning: { effort } } : {};
  const include: OpenAI.Responses.ResponseIncludable[] = [
    ...(o.carry ? (["reasoning.encrypted_content"] as const) : []),
    ...(o.sources ? (["web_search_call.action.sources"] as const) : []),
  ];
  return {
    reasoning: { effort },
    ...(include.length && { include }),
    ...(o.cacheKey && { prompt_cache_key: o.cacheKey }),
    ...(o.terse && { text: { verbosity: "low" as const } }),
  };
}

/** Compatible endpoints opt in separately: many reject reasoning settings entirely. */
export function backgroundTuned(): ReturnType<typeof tuned> {
  if (config.provider === "compatible" && config.backgroundReasoning) return { reasoning: { effort: "low" } };
  return tuned("low");
}

/**
 * Voice notes and images use OpenAI-style audio and image APIs. With Azure or OpenAI as the provider that's the same
 * account; with Claude (which has neither) or another server, inkling uses Azure or OpenAI keys if they're also set.
 * Undefined means the feature is off.
 */
let mediaClient: OpenAI | undefined;
export function media(): { kind: "azure" } | { kind: "openai"; client: OpenAI } | undefined {
  if (config.provider === "azure") return { kind: "azure" };
  if (config.provider === "openai" || config.provider === "compatible") return { kind: "openai", client: ai() };
  if (azureKeys()) return { kind: "azure" };
  if (process.env.OPENAI_API_KEY) return { kind: "openai", client: (mediaClient ??= new OpenAI()) };
}
