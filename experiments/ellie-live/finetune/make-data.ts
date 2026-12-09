// Made-up voice conversations for distilling Ellie's local model: fake people, fake notes, the real voice prompt,
// and the current local model (Qwen3.5 4B) as the teacher. Writes JSONL chat examples. Nothing from real chats.
import { writeFileSync, appendFileSync, existsSync, readFileSync } from "node:fs";
import { voiceInstructions, VOICE_DRAFT_RULE } from "./voice-context.js";

const URL = process.env.LLM_URL!, KEY = process.env.LLM_KEY!, OUT = process.env.OUT!, PER = Number(process.env.PER ?? 8);
const people = [
  { name: "Maya", timezone: "Europe/London", city: "Bristol", notes: ["Vegetarian.", "Sister Priya lives in Leeds.", "Goes climbing on Thursdays.", "Works as a nurse, often on night shifts."] },
  { name: "Arjun", timezone: "Asia/Kolkata", city: "Pune", language: "Hinglish", notes: ["Prefers Hinglish replies.", "Has a dog called Bruno.", "Training for a 10k run in March.", "Allergic to peanuts."] },
  { name: "Sam", timezone: "America/New_York", city: "Brooklyn", notes: ["Software engineer at a small startup.", "Partner is Jordan.", "Learning to play the piano.", "Drinks oat milk, no sugar."] },
  { name: "Lena", timezone: "Europe/Berlin", city: "Hamburg", notes: ["Studying for a German driving test.", "Has two kids, Mia (6) and Felix (9).", "Prefers short answers."] },
  { name: "Kofi", timezone: "Africa/Accra", city: "Accra", notes: ["Runs a small bakery.", "Supports Arsenal.", "Mother's birthday is 14 March."] },
  { name: "Riya", timezone: "Asia/Kolkata", city: "Bengaluru", notes: ["Product designer.", "Moving flats next month.", "Trying to sleep before midnight."] },
];
const scenarios = [
  "greetings and how-are-you small talk", "telling the assistant about their day", "feeling tired or stressed and wanting a kind word",
  "quick general knowledge questions", "science questions a curious adult asks", "history questions", "word meanings and spellings",
  "cooking: what to make with what they have", "recipe steps while cooking", "how long to boil or bake something",
  "health and sleep habits (general, not medical emergencies)", "exercise and running tips", "travel planning ideas",
  "packing for a trip", "gift ideas for family", "planning a weekend", "advice on a tricky conversation with a friend",
  "work productivity questions", "learning a new skill", "book and film recommendations by taste", "jokes and fun facts",
  "asking about something in their saved notes", "follow-up questions to the assistant's last answer", "changing their mind mid-request",
  "questions with misheard words from speech recognition", "very short replies like yes, no, thanks, go on", "asking the assistant to repeat or say more",
  "asking to explain something simply", "comparing two options", "home and cleaning tips", "plants and gardening", "pets",
  "money and budgeting tips in general terms", "unit conversions and rough estimates", "asking the time or the date",
  "setting a reminder or alarm", "asking about tomorrow's weather", "asking for the latest news or sports scores",
  "asking to message or email someone", "asking about their calendar", "asking the assistant to look something up online",
  "asking to remember a new personal fact", "asking what it remembered from an older conversation", "Hinglish casual chat",
  "story or long answer requests: tell me a story, list all of something", "counting or reciting something long",
];
const stamp = (d: Date, tz: string) => d.toLocaleString("en-GB", { timeZone: tz, dateStyle: "full", timeStyle: "short" });

async function chat(body: unknown): Promise<string> {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`${URL}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(String(r.status));
      const j = await r.json() as { output?: { content?: { text?: string }[] }[] };
      return (j.output ?? []).flatMap(o => o.content ?? []).map(c => c.text ?? "").join("").trim();
    } catch { await new Promise(r => setTimeout(r, 2000)); }
  }
  return "";
}
const msg = (role: string, content: string) => ({ type: "message", role, content });

async function utterances(scenario: string, person: typeof people[number]): Promise<string[][]> {
  const text = await chat({ model: "x", max_output_tokens: 900, input: [msg("user",
    `Write ${PER} short made-up conversations a person named ${person.name} in ${person.city} might have with a voice assistant on their phone, about: ${scenario}. `
    + `Each conversation is three things the person says, in order, each one following on from the last (assume the assistant answered in between). `
    + `Write them as a speech transcript: lowercase, little punctuation, casual spoken wording, sometimes a filler word or a misheard word. `
    + `${person.language === "Hinglish" ? "Mix Hindi and English the way people in India speak, in Roman letters. " : ""}`
    + `Output only JSON: an array of ${PER} arrays of 3 strings.`)] });
  try {
    const arr = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1));
    return (arr as unknown[]).filter((c): c is string[] => Array.isArray(c) && c.length >= 2 && c.every(s => typeof s === "string" && s.length > 1 && s.length < 300));
  } catch { return []; }
}

const NOTES = /^\W*(?:you are \w+\b|the (?:user|person)\b|user\s*:|let me (?:think|analy[sz]e)\b|thinking\b|<think|analysis\b|response\s*:|reply\s*:)/i;
let made = existsSync(OUT) ? readFileSync(OUT, "utf8").split("\n").filter(Boolean).length : 0;
const t0 = Date.now();
const blocks = JSON.parse(readFileSync(process.env.UTT!, "utf8")) as { scenario: string; person: string; convs: string[][] }[];
for (const [b, block] of blocks.entries()) {
  const person = people.find(p => p.name === block.person)!;
  const system = voiceInstructions({ name: person.name, timezone: person.timezone, city: person.city, language: person.language } as never, person.notes, "app") + VOICE_DRAFT_RULE;
  for (const turns of block.convs.filter(c => c.every(s => typeof s === "string" && s.length > 1 && s.length < 300))) {
    let at = new Date(Date.UTC(2026, Math.floor(Math.random() * 12), 1 + Math.floor(Math.random() * 27), Math.floor(Math.random() * 24), Math.floor(Math.random() * 60)));
    const history: { role: string; content: string }[] = [];
    for (const said of turns) {
      const user = `[${stamp(at, person.timezone)}] (voice app transcript) ${said.trim()}`;
      const reply = await chat({ model: "x", instructions: system, max_output_tokens: 400, input: [...history, { role: "user", content: user }].map(m => msg(m.role, m.content)) });
      if (!reply || NOTES.test(reply) || reply.length > 1500) break;
      appendFileSync(OUT, JSON.stringify({ scenario: block.scenario, messages: [{ role: "system", content: system }, ...history, { role: "user", content: user }, { role: "assistant", content: reply }] }) + "\n");
      made++;
      if (reply.includes("<VOICE_TOOLS>")) break;
      history.push({ role: "user", content: user }, { role: "assistant", content: reply });
      at = new Date(at.getTime() + 20_000 + Math.random() * 60_000);
    }
  }
  console.error(`${made} examples, ${Math.round((Date.now() - t0) / 60000)} min, block ${b + 1}/${blocks.length}`);
}
writeFileSync(OUT + ".done", String(made));
