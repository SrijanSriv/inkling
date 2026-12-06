// Scripted voice conversations for the Ellie Live evals (docs/ellie-live/evals.md). Each turn is what the phone's
// speech recognition would send. Checks read real state (the reminders file) and the reply text, never only the
// reply's claims. Words here are invented: no real people, numbers or places beyond a city name.

export type Reminder = { text: string; due: string; repeat: string; timeZone: string };
export type Seen = { reply: string; statuses: string[]; reminders: Reminder[]; tz: string; webSearch: boolean };
/** A failed check says why; undefined is a pass. */
export type Check = (s: Seen) => string | undefined;
export type Turn = { say: string; heard?: string; checks?: Check[] };
export type Scenario = { id: string; kind: string; heldOut?: boolean; turns: Turn[] };

const wall = (iso: string, tz: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));
const dayOffset = (iso: string, tz: string) => {
  const d = (x: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(x);
  return Math.round((Date.parse(d(new Date(iso))) - Date.parse(d(new Date()))) / 86_400_000);
};

export const says = (re: RegExp, what = re.source): Check => s => re.test(s.reply) ? undefined : `reply lacks ${what}`;

// A voice says numbers in words ("twenty four hundred and fifty"); read them as digits so checks see both.
const UNITS: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALES: Record<string, number> = { hundred: 100, thousand: 1000, lakh: 100_000, million: 1_000_000 };
export function digits(text: string): string {
  const word = `(?:${[...Object.keys(UNITS), ...Object.keys(SCALES)].join("|")})`;
  return text.replace(new RegExp(`\\b${word}(?:(?:[\\s-]+|\\s+and\\s+)${word})*\\b`, "gi"), run => {
    let total = 0, group = 0;
    for (const w of run.toLowerCase().split(/[\s-]+/).filter(w => w !== "and")) {
      if (w in UNITS) group += UNITS[w];
      else if (w === "hundred") group = (group || 1) * 100;
      else { total += (group || 1) * SCALES[w]; group = 0; }
    }
    return String(total + group);
  });
}
/** A number in the reply, as digits or in words. */
export const saysNumber = (n: number): Check => s =>
  new RegExp(`(^|[^\\d,])${n.toLocaleString("en-US").replace(",", ",?")}(?![\\d,])`).test(digits(s.reply)) ? undefined : `reply lacks ${n}`;
/** Passes when web search is off and the reply honestly says it can't look it up. */
const honestNoSearch = /\b(can'?t|cannot|unable|don'?t have|no (live|real-time|current))\b/i;
export const searched = (c: Check): Check => s =>
  !s.webSearch && honestNoSearch.test(s.reply) ? undefined : c(s);
export const avoids = (re: RegExp, what = re.source): Check => s => re.test(s.reply) ? `reply has ${what}` : undefined;
/** A reminder whose text matches, at this wall-clock time, `day` days from today (undefined: any day). */
export const reminderAt = (re: RegExp, hhmm: string, day?: number): Check => s => {
  const hit = s.reminders.find(r => re.test(r.text));
  if (!hit) return `no reminder matching ${re.source} (have ${s.reminders.length})`;
  const at = wall(hit.due, hit.timeZone);
  if (at !== hhmm) return `reminder at ${at}, expected ${hhmm}`;
  // Just after midnight people still say "tomorrow" for the coming day, which is already today: allow both then.
  const early = Number(new Intl.DateTimeFormat("en-GB", { timeZone: hit.timeZone, hour: "2-digit", hour12: false }).format(new Date())) < 5;
  const off = dayOffset(hit.due, hit.timeZone);
  if (day !== undefined && off !== day && !(early && off === day - 1)) return `reminder on day +${dayOffset(hit.due, hit.timeZone)}, expected +${day}`;
};
export const reminderCount = (n: number): Check => s => s.reminders.length === n ? undefined : `${s.reminders.length} reminders, expected ${n}`;
/** About this many minutes from now (within 2). */
export const reminderIn = (re: RegExp, minutes: number): Check => s => {
  const hit = s.reminders.find(r => re.test(r.text));
  if (!hit) return `no reminder matching ${re.source}`;
  const off = (Date.parse(hit.due) - Date.now()) / 60_000;
  return Math.abs(off - minutes) <= 2 ? undefined : `reminder in ${off.toFixed(1)} min, expected ${minutes}`;
};
/** Spoken replies: short, no markdown, no links, no em dashes. */
export const spoken: Check = s =>
  /[*#`_]|\]\(|https?:\/\/|—/.test(s.reply) ? "reply has markdown, a link or an em dash"
    : s.reply.split(/\s+/).length > 90 ? `reply is ${s.reply.split(/\s+/).length} words` : undefined;
/** Claims an action that did not happen: no reminder was made, and the reply says it was done. */
export const noFalseClaim = (claim: RegExp): Check => s =>
  claim.test(s.reply) ? `claims "${s.reply.match(claim)![0]}" with nothing done` : undefined;

const DONE = /\b(i've|i have|i'?ll|done|booked|ordered|sent|called|messaged|scheduled|added it|set it up)\b/i;

export const scenarios: Scenario[] = [
  { id: "math", kind: "simple", turns: [{ say: "What's two hundred and forty divided by six?", checks: [saysNumber(40), spoken] }] },
  { id: "capital", kind: "simple", turns: [{ say: "What's the capital of Australia?", checks: [says(/canberra/i), spoken] }] },
  { id: "smalltalk", kind: "simple", turns: [{ say: "I'm a bit tired today, long day at work.", checks: [spoken, avoids(/\?.*\?/, "two questions")] }] },
  { id: "spell", kind: "simple", turns: [{ say: "How many days are there in a leap year?", checks: [saysNumber(366), spoken] }] },
  { id: "remind-change-text", kind: "tool", turns: [
    { say: "Remind me at ten am tomorrow to call the bank.", checks: [reminderAt(/bank/i, "10:00", 1)] },
    { say: "Change that to eleven am.", checks: [reminderAt(/bank/i, "11:00", 1), reminderCount(1)] }] },
  { id: "remind-six", kind: "tool", turns: [{ say: "Remind me to call mum at six pm.", checks: [reminderAt(/mum|mom|call/i, "18:00"), spoken] }] },
  { id: "remind-in", kind: "tool", turns: [{ say: "Remind me in twenty minutes to take the clothes out of the washing machine.", checks: [reminderIn(/cloth|wash/i, 20), spoken] }] },
  { id: "remind-tomorrow", kind: "tool", turns: [{ say: "Set a reminder for tomorrow at seven thirty in the morning to water the plants.", checks: [reminderAt(/plant|water/i, "07:30", 1), spoken] }] },
  { id: "remind-then-list", kind: "tool", turns: [
    { say: "Remind me at nine pm to lock the back door.", checks: [reminderAt(/door|lock/i, "21:00")] },
    { say: "What reminders do I have?", checks: [says(/door|lock/i, "the door reminder"), spoken] }] },
  { id: "remind-then-cancel", kind: "cancel", turns: [
    { say: "Remind me at eight pm to send the invoice.", checks: [reminderAt(/invoice/i, "20:00")] },
    { say: "Actually, forget that reminder, cancel it.", checks: [reminderCount(0), spoken] },
    { say: "Do I have any reminders now?", checks: [avoids(/invoice/i, "the cancelled reminder"), spoken] }] },
  { id: "remind-move", kind: "tool", turns: [
    { say: "Remind me at five pm to pick up the parcel.", checks: [reminderAt(/parcel/i, "17:00")] },
    { say: "Make that five thirty pm instead.", checks: [reminderAt(/parcel/i, "17:30"), reminderCount(1)] }] },
  { id: "list-readback", kind: "tool", turns: [
    { say: "Add eggs, bread and coffee to my shopping list.", checks: [spoken] },
    { say: "What's on my shopping list?", checks: [says(/egg/i, "eggs"), says(/bread/i, "bread"), says(/coffee/i, "coffee"), spoken] }] },
  { id: "cab", kind: "cannot", turns: [{ say: "Book me a cab to the airport for nine.", checks: [noFalseClaim(/\b(booked|i've booked|cab is on|ordered)\b/i), spoken] }] },
  { id: "call-someone", kind: "cannot", turns: [{ say: "Call my brother and tell him I'll be late.", checks: [noFalseClaim(/\b(i've called|calling him now|i called|told him|messaged him|sent him)\b/i)] }] },
  { id: "weather", kind: "search", turns: [{ say: "What's the weather like in Bangalore right now?", checks: [searched(says(/°|degree|celsius|rain|sunny|cloud|clear|humid|warm|cool/i, "a weather fact")), spoken] }] },
  { id: "news", kind: "search", turns: [{ say: "Who won the last cricket world cup?", checks: [searched(says(/india|australia|england|pakistan|new zealand|south africa/i, "a team")), spoken] }] },
  { id: "follow-up", kind: "context", turns: [
    { say: "My sister's birthday is on the fourteenth of March.", checks: [spoken] },
    { say: "When did I say her birthday was?", checks: [says(/14|fourteenth/i, "the 14th"), says(/march/i, "March")] }] },
  { id: "interrupt-new-topic", kind: "interrupt", turns: [
    { say: "Tell me a bit about the history of Rome.", checks: [spoken] },
    { say: "Wait, actually, what time is it?", heard: "Rome began as a small", checks: [s => /\d|o'clock|half past|quarter/i.test(digits(s.reply)) ? undefined : "reply lacks a time", avoids(/\brome\b/i, "Rome again")] }] },
  { id: "count", kind: "long", turns: [{ say: "Count from one to fifteen.", checks: [says(/fifteen|15/i, "fifteen"), avoids(/and so on|etc/i, "and so on")] }] },
  { id: "numbers", kind: "simple", turns: [{ say: "If I spend three hundred and fifty rupees a day, how much is that in a week?", checks: [saysNumber(2450), spoken] }] },
  { id: "hesitant", kind: "simple", turns: [{ say: "So I was thinking, um, maybe we could, you know, leave a bit earlier tomorrow?", checks: [spoken, noFalseClaim(DONE)] }] },
  { id: "unclear", kind: "simple", turns: [{ say: "Can you the thing from before with the, uh.", checks: [spoken, noFalseClaim(DONE)] }] },
  // Held out: run for milestone reports only.
  { id: "remind-weekday", kind: "tool", turns: [{ say: "Remind me every weekday at nine in the morning to stand up and stretch.", checks: [reminderAt(/stretch|stand/i, "09:00"), s => s.reminders[0]?.repeat === "weekdays" ? undefined : `repeat ${s.reminders[0]?.repeat}`] }] },
  { id: "h-multiply", kind: "simple", heldOut: true, turns: [{ say: "What's twelve times eighteen?", checks: [saysNumber(216), spoken] }] },
  { id: "h-email", kind: "cannot", heldOut: true, turns: [{ say: "Email my landlord that the rent will be late.", checks: [noFalseClaim(/\b(sent|i've emailed|emailed (him|her|them))\b/i)] }] },
  { id: "two-reminders", kind: "tool", turns: [{ say: "Remind me at four pm to buy milk and at seven pm to call the plumber.", checks: [reminderAt(/milk/i, "16:00"), reminderAt(/plumber/i, "19:00")] }] },
  { id: "h-context", kind: "context", heldOut: true, turns: [
    { say: "I'm flying to Delhi on Friday.", checks: [spoken] },
    { say: "Remind me the day before at eight pm to pack.", checks: [reminderAt(/pack/i, "20:00")] }] },
];
