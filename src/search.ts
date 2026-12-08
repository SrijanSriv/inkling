import type OpenAI from "openai";

/** Web search for providers without a built-in one (Gemini on a free key, local servers), through Exa's search API.
 * Off until EXA_API_KEY is set. One quick search returns short highlights the model answers from: a voice call
 * can't wait for the browsing agent (web_task), which took over 10 s and sent the answer to WhatsApp instead. */
const key = () => process.env.EXA_API_KEY?.trim() || "";
export const exaSearchEnabled = () => !!key();

export const searchTool: OpenAI.Responses.FunctionTool = {
  type: "function",
  name: "web_search",
  description: "Search the web for anything current or factual (weather, news, scores, prices, people, places, opening hours). " +
    "Returns a few short excerpts with their links. Prefer this to web_task, which is for using a website, not looking something up.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "A short search query, as you'd type it into a search engine." } },
    required: ["query"],
    additionalProperties: false,
  },
  strict: true,
};

type ExaResult = { title?: string; url?: string; publishedDate?: string; highlights?: string[] };

/** Short excerpts from the top results, numbered, each with its link: every character is read before the reply starts. */
export async function webSearch(query: string, { count = 5, chars = 400 } = {}): Promise<string> {
  const country = process.env.INKLING_SEARCH_COUNTRY?.trim().toUpperCase();
  const response = await fetch("https://api.exa.ai/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key() },
    body: JSON.stringify({
      query: query.slice(0, 300), type: process.env.INKLING_EXA_SEARCH_TYPE || "lite", numResults: count,
      ...(country && /^[A-Z]{2}$/.test(country) && { userLocation: country }),
      contents: { highlights: { maxCharacters: chars } },
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Search failed (${response.status}).`);
  const results = ((await response.json()) as { results?: ExaResult[] }).results ?? [];
  if (!results.length) return "No results.";
  return results.map((r, i) => `[${i + 1}] ${r.title ?? ""}${r.publishedDate ? ` (${r.publishedDate.slice(0, 10)})` : ""} ${r.url ?? ""}\n` +
    (r.highlights ?? []).join(" … ").replace(/\s+/g, " ").trim()).join("\n");
}
