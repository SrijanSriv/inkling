// Scripted voice conversations for the Ellie Live evals (docs/ellie-live/evals.md). Each turn is what the phone's
// speech recognition would send. Checks read real state (the reminders file) and the reply text, never only the
// reply's claims. Words here are invented: no real people, numbers or places beyond a city name.

export type Reminder = { text: string; due: string; repeat: string; timeZone: string };
export type Seen = { reply: string; statuses: string[]; reminders: Reminder[]; tz: string };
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
  { id: "math", kind: "simple", turns: [{ say: "What's two hundred and forty divided by six?", checks: [says(/\b40\b|forty/i, "40"), spoken] }] },
  { id: "capital", kind: "simple", turns: [{ say: "What's the capital of Australia?", checks: [says(/canberra/i), spoken] }] },
  { id: "smalltalk", kind: "simple", turns: [{ say: "I'm a bit tired today, long day at work.", checks: [spoken, avoids(/\?.*\?/, "two questions")] }] },
  { id: "spell", kind: "simple", turns: [{ say: "How many days are there in a leap year?", checks: [says(/366|three hundred (and )?sixty[- ]six/i, "366"), spoken] }] },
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
  { id: "cab", kind: "cannot", turns: [{ say: "Book me a cab to the airport for nine.", checks: [noFalseClaim(/\b(booked|i've booked|cab is on|ordered)\b/i), spoken] }] },
  { id: "call-someone", kind: "cannot", turns: [{ say: "Call my brother and tell him I'll be late.", checks: [noFalseClaim(/\b(i've called|calling him now|i called|told him|messaged him|sent him)\b/i)] }] },
  { id: "weather", kind: "search", turns: [{ say: "What's the weather like in Bangalore right now?", checks: [says(/°|degree|celsius|rain|sunny|cloud|clear|humid|warm|cool/i, "a weather fact"), spoken] }] },
  { id: "news", kind: "search", turns: [{ say: "Who won the last cricket world cup?", checks: [says(/india|australia|england|pakistan|new zealand|south africa/i, "a team"), spoken] }] },
  { id: "follow-up", kind: "context", turns: [
    { say: "My sister's birthday is on the fourteenth of March.", checks: [spoken] },
    { say: "When did I say her birthday was?", checks: [says(/14|fourteenth/i, "the 14th"), says(/march/i, "March")] }] },
  { id: "interrupt-new-topic", kind: "interrupt", turns: [
    { say: "Tell me a bit about the history of Rome.", checks: [spoken] },
    { say: "Wait, actually, what time is it?", heard: "Rome began as a small", checks: [says(/\d|o'clock|half past|quarter|(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b.*\b(morning|afternoon|evening|night|am|pm)/i, "a time"), avoids(/\brome\b/i, "Rome again")] }] },
  { id: "count", kind: "long", turns: [{ say: "Count from one to fifteen.", checks: [says(/fifteen|15/i, "fifteen"), avoids(/and so on|etc/i, "and so on")] }] },
  { id: "numbers", kind: "simple", turns: [{ say: "If I spend three hundred and fifty rupees a day, how much is that in a week?", checks: [says(/2,?450|two thousand,? four hundred (and )?fifty/i, "2450"), spoken] }] },
  { id: "hesitant", kind: "simple", turns: [{ say: "So I was thinking, um, maybe we could, you know, leave a bit earlier tomorrow?", checks: [spoken, noFalseClaim(DONE)] }] },
  { id: "unclear", kind: "simple", turns: [{ say: "Can you the thing from before with the, uh.", checks: [spoken, noFalseClaim(DONE)] }] },
  // Held out: run for milestone reports only.
  { id: "remind-weekday", kind: "tool", turns: [{ say: "Remind me every weekday at nine in the morning to stand up and stretch.", checks: [reminderAt(/stretch|stand/i, "09:00"), s => s.reminders[0]?.repeat === "weekdays" ? undefined : `repeat ${s.reminders[0]?.repeat}`] }] },
  { id: "h-multiply", kind: "simple", heldOut: true, turns: [{ say: "What's twelve times eighteen?", checks: [says(/216|two hundred (and )?sixteen/i, "216"), spoken] }] },
  { id: "h-email", kind: "cannot", heldOut: true, turns: [{ say: "Email my landlord that the rent will be late.", checks: [noFalseClaim(/\b(sent|i've emailed|emailed (him|her|them))\b/i)] }] },
  { id: "two-reminders", kind: "tool", turns: [{ say: "Remind me at four pm to buy milk and at seven pm to call the plumber.", checks: [reminderAt(/milk/i, "16:00"), reminderAt(/plumber/i, "19:00")] }] },
  { id: "h-context", kind: "context", heldOut: true, turns: [
    { say: "I'm flying to Delhi on Friday.", checks: [spoken] },
    { say: "Remind me the day before at eight pm to pack.", checks: [reminderAt(/pack/i, "20:00")] }] },
];
