import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { seal, unseal } from "./secrets.js";
import { nextDue } from "./reminders.js";
import { friendlyTime, zonedToUtc } from "./time.js";
import { callCommand, callPlan, callSpeech, callSid, phoneNumber, type ApprovalEvidence, type CallCommand, type CallPlan, type CallReply, type CallingSettings } from "./calling-types.js";

const carrierStatus = z.enum(["queued", "initiated", "ringing", "in-progress", "completed", "busy", "failed", "no-answer", "canceled"]);
const terminal = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);
const statusOrder = (s: CarrierStatus) => terminal.has(s) ? 4 : s === "in-progress" ? 3 : s === "ringing" ? 2 : s === "initiated" ? 1 : 0;
const progress = z.discriminatedUnion("state", [
  z.object({ state: z.literal("submitting") }),
  z.object({ state: z.literal("bound"), sid: callSid, status: carrierStatus }),
  z.object({ state: z.literal("unknown"), sid: callSid.optional() }),
  z.object({ state: z.literal("ended"), sid: callSid.optional(), status: z.string().max(80) }),
]);
const phase = z.discriminatedUnion("state", [
  z.object({ state: z.literal("presenting") }),
  z.object({ state: z.literal("pending"), shownAt: z.number() }),
  z.object({ state: z.literal("scheduled"), nextAt: z.number() }),
  z.object({ state: z.literal("approved") }),
  z.object({ state: z.literal("cancelled") }),
]);
const savedPlan = z.preprocess(value => value && typeof value === "object" && !("speech" in value) ? { ...value, speech: "cloud" } : value, callPlan);
const jobSchema = z.object({ id: z.string(), owner: z.string(), source: z.string(), signature: z.string(), to: phoneNumber,
  plan: savedPlan, opening: z.string().max(800), timezone: z.string(), policy: z.string(), createdAt: z.number(), phase });
const attemptSchema = z.object({ id: z.string(), job: z.string(), owner: z.string(), nonce: z.string(), to: phoneNumber,
  goal: z.string(), opening: z.string(), kind: z.enum(["personal", "task", "reminder", "announcement"]), speech: callSpeech.default("cloud"), maxSeconds: z.number(), startedAt: z.number(),
  reserved: z.number(), progress, cancelRequested: z.boolean(), session: z.string().optional(), summary: z.string().max(3500).optional(), lastSequence: z.number().default(-1) });
const stateSchema = z.object({ next: z.number().int().nonnegative(), jobs: z.array(jobSchema).max(500), attempts: z.array(attemptSchema).max(2000),
  events: z.array(z.object({ id: z.string(), owner: z.string(), text: z.string().max(6000) })).max(100) });
export type CallAttempt = z.infer<typeof attemptSchema>;
export type CarrierStatus = z.infer<typeof carrierStatus>;
export type Owner = { id: string; name: string; phone: string; timezone: string; owner: boolean };
export interface CallProvider {
  create(attempt: CallAttempt): Promise<{ sid: string; status: CarrierStatus }>;
  stop(sid: string): Promise<void>;
  lookup(sid: string): Promise<{ sid: string; status: CarrierStatus }>;
}
export class CallRejected extends Error {}
export type CallIdentity = { accountSid: string; from: string; to: string; sid: string };

export class Calling {
  private state: z.infer<typeof stateSchema>;
  private poisoned = false;
  private readonly policy: string;
  constructor(readonly settings: CallingSettings, private file: string, private provider: CallProvider,
    private owner: (id: string) => Owner | undefined, private now: () => number = Date.now) {
    try { this.state = stateSchema.parse(JSON.parse(unseal(readFileSync(file, "utf8")))); }
    catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw new Error("Calling state is unreadable; left untouched.");
      this.state = { next: 0, jobs: [], attempts: [], events: [] };
    }
    this.policy = createHash("sha256").update(JSON.stringify([settings.accountSid, settings.from, settings.publicUrl,
      settings.maxSeconds, settings.ratePerMinute, settings.relayRatePerMinute, settings.dailyBudget, settings.perCallBudget, settings.countryPrefixes, settings.language, settings.localSpeech, "speech-choice-v1"])).digest("hex");
    const legacyPolicy = createHash("sha256").update(JSON.stringify([settings.accountSid, settings.from, settings.publicUrl,
      settings.maxSeconds, settings.ratePerMinute, settings.relayRatePerMinute, settings.dailyBudget, settings.perCallBudget, settings.countryPrefixes, settings.language])).digest("hex");
    for (const job of this.state.jobs) if (!job.signature.includes('"speech":') && job.plan.speech === "cloud" && job.policy === legacyPolicy) {
      if (job.phase.state === "pending" || job.phase.state === "presenting") job.phase = { state: "cancelled" };
      else job.policy = this.policy;
    }
    for (const job of this.state.jobs) if (job.policy !== this.policy && ["presenting", "pending"].includes(job.phase.state)) job.phase = { state: "cancelled" };
    for (const attempt of this.state.attempts) if (attempt.progress.state !== "ended") {
      attempt.progress = { state: "unknown", ...("sid" in attempt.progress ? { sid: attempt.progress.sid } : {}) };
      delete attempt.session;
    }
    this.persist();
  }

  private persist(): void {
    if (this.poisoned) throw new Error("Calling storage needs attention; no new calls are allowed.");
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const fd = openSync(`${this.file}.tmp`, "w", 0o600);
      try { writeFileSync(fd, seal(JSON.stringify(this.state))); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(`${this.file}.tmp`, this.file);
      const dir = openSync(path.dirname(this.file), "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch { this.poisoned = true; throw new Error("Calling storage could not be flushed; further dialing is blocked."); }
  }

  private authorize(actor: string): Owner {
    const user = this.owner(actor);
    if (!user?.owner) throw new Error("Calling is available only to the registered owner in their private chat.");
    return user;
  }
  private event(owner: string, text: string): void {
    this.state.events.push({ id: randomBytes(12).toString("hex"), owner, text });
    this.state.events = this.state.events.slice(-100);
  }
  private active(): boolean { return this.state.attempts.some(a => a.progress.state !== "ended"); }
  private reservation(seconds: number): number { return Math.ceil(seconds / 60) * this.settings.ratePerMinute; }
  private preview(job: z.infer<typeof jobSchema>): string {
    const schedule = job.plan.kind === "reminder" ? `\nWhen: ${friendlyTime(zonedToUtc(job.plan.when, job.timezone), job.timezone)} (${job.timezone}), ${job.plan.repeat === "none" ? "once" : job.plan.repeat}. Missed occurrences are skipped, never redialed.` : "";
    const speech = job.plan.speech === "local" && job.plan.kind === "announcement" ? "Local speech: Kokoro reads the approved message through your private speech gateway. Twilio carries the phone audio. No transcription." : job.plan.speech === "local" ? "Local speech: local transcription and Kokoro through your private speech gateway. Phone audio still travels through Twilio." : job.plan.kind === "announcement" ? "Cloud speech: Twilio text-to-speech reads the approved message." : "Cloud speech: Twilio ConversationRelay handles transcription and speaking.";
    const context = job.plan.kind === "personal" ? "Personal Ellie conversation. After answering, open WhatsApp for your fresh call code. Enter its eight digits on the phone keypad, then #. Only then does private conversation begin. Voice cannot approve outgoing actions." : job.plan.kind === "announcement" ? "Spoken message only. No code, private history, listening or tools. It reads the message and ends. Anyone answering, including voicemail, may hear the approved message." : "Task-only conversation: only this approved purpose is shared, with no private Ellie history or tools.";
    return `${job.id} · Call from ${this.settings.from} to ${job.to}\nPurpose: ${job.plan.kind === "announcement" ? "Read this exact approved message" : job.plan.goal}${schedule}\n${speech}\n${context}\nOpening: ${job.opening}\nLimit: ${job.plan.maxSeconds} seconds; voice allowance $${this.reservation(job.plan.maxSeconds).toFixed(2)} per attempt at the configured rate estimate. Existing model usage, taxes and number rental are separate.\nNo recording is requested. ${job.plan.kind === "announcement" ? "No in-call model or tools are used." : "Conversation reasoning uses your configured AI provider."} A failed speech service never switches to the other flow automatically.\nReply yes ${job.id} in a later typed message to ${job.plan.kind === "reminder" ? "enable this reminder schedule" : "make one attempt"}, or cancel ${job.id}. Approval expires in 30 minutes.`;
  }

  async handle(input: CallCommand): Promise<CallReply> {
    const command = callCommand.parse(input), user = this.authorize(command.actor);
    if (this.poisoned) throw new Error("Calling storage needs attention.");
    if (command.action === "status") return { ok: true, text: this.status(user.id) };
    if (command.action === "events") return { ok: true, text: "", events: this.state.events.filter(e => e.owner === user.id).slice(0, 10).map(({ id, text }) => ({ id, text })) };
    if (command.action === "ack") { this.state.events = this.state.events.filter(e => e.owner !== user.id || e.id !== command.id); this.persist(); return { ok: true, text: "Acknowledged." }; }
    if (command.action === "session") {
      const a = this.attempt(command.nonce);
      if (!a || a.owner !== user.id || a.kind !== "personal" || a.session !== command.session || a.cancelRequested || a.progress.state !== "bound" || a.progress.status !== "in-progress" || a.to !== `+${user.phone}`) return { ok: false, text: "Personal call session is not active." };
      return { ok: true, text: "", session: { id: a.job, owner: user.id, kind: "personal" } };
    }
    if (command.action === "prepare") return this.prepare(user, command.requestId, command.plan);
    const job = this.state.jobs.find(j => j.owner === user.id && j.id === command.id);
    if (!job) throw new Error("No such call request here. Use /calls for current requests.");
    if (command.action === "shown") {
      if (job.phase.state === "presenting") { job.phase = { state: "pending", shownAt: this.now() }; this.persist(); }
      return { ok: true, text: "Call preview shown; nothing was dialed." };
    }
    if (command.action === "cancel") {
      job.phase = { state: "cancelled" };
      const attempt = this.state.attempts.findLast(a => a.job === job.id && a.progress.state !== "ended");
      if (attempt) attempt.cancelRequested = true;
      this.persist();
      if (attempt && "sid" in attempt.progress && attempt.progress.sid) await this.stop(attempt);
      return { ok: true, text: attempt ? `${job.id}: stopping was requested. Use /calls to check the confirmed call state.` : `${job.id}: cancelled; it will not dial.` };
    }
    this.validateApproval(job, command.evidence);
    if (command.action === "resolve") {
      const attempt = this.state.attempts.findLast(a => a.job === job.id && a.progress.state === "unknown");
      if (!attempt || attempt.session) throw new Error("There is no unresolved attempt to reconcile.");
      if ("sid" in attempt.progress && attempt.progress.sid) throw new Error("This attempt has a provider call ID. Its state must be checked with Twilio, rather than marked not placed.");
      attempt.progress = { state: "ended", status: "owner-confirmed-not-placed" }; job.phase = { state: "cancelled" }; this.persist();
      return { ok: true, text: `${job.id}: recorded your confirmation that no call was placed. No redial was made.` };
    }
    if (job.phase.state !== "pending") return { ok: false, text: `${job.id}: that approval was already used or the request is no longer pending.` };
    if (job.policy !== this.policy) throw new Error("Calling settings changed. Ask for a new preview.");
    if (job.plan.kind === "reminder") {
      if (`+${user.phone}` !== job.to) throw new Error("Your registered number changed. Ask for a new reminder preview.");
      const nextAt = zonedToUtc(job.plan.when, job.timezone).getTime();
      if (nextAt <= this.now()) throw new Error("That reminder time has passed. Ask for a new preview.");
      job.phase = { state: "scheduled", nextAt }; this.persist();
      return { ok: true, text: `${job.id}: call reminder enabled. It calls only your approved number, with no redial. Cancel it with cancel ${job.id}.` };
    }
    if ((job.plan.kind === "personal" || job.plan.kind === "announcement") && `+${user.phone}` !== job.to) throw new Error("Your registered number changed. Ask for a new personal-call preview.");
    this.checkBudget(job.plan.maxSeconds);
    job.phase = { state: "approved" };
    const attempt = this.reserve(job);
    void this.submit(attempt);
    return { ok: true, text: `${job.id}: the approved call is being submitted once. This is not a connection or task-completion confirmation.` };
  }

  private prepare(user: Owner, source: string, plan: CallPlan): CallReply {
    const signature = JSON.stringify(plan), old = this.state.jobs.find(j => j.owner === user.id && j.source === source);
    if (old) {
      if (old.signature !== signature) throw new Error("That request ID already belongs to a different call preview.");
      if (!["presenting", "pending"].includes(old.phase.state)) return { ok: false, text: `${old.id}: this request was already handled. Use /calls for its state; a new call needs a new preview.` };
      return { ok: true, id: old.id, text: this.preview(old) };
    }
    if (this.state.jobs.length >= 500 || this.state.attempts.length >= 2000) throw new Error("Calling history is full; an operator must archive resolved records before adding more.");
    if (plan.kind === "personal" && plan.maxSeconds < 120) throw new Error("Personal conversations need at least 120 seconds for verification and talking. For a short spoken message without private context, use a spoken-message call instead.");
    if (plan.kind === "announcement" && plan.maxSeconds < Math.max(30, Math.ceil((plan.text.split(/\s+/).length + 7) * 0.6 + 8))) throw new Error("Allow more time to read the complete message, or shorten its text.");
    if (plan.maxSeconds > this.settings.maxSeconds) throw new Error(`The configured maximum is ${this.settings.maxSeconds} seconds.`);
    const to = phoneNumber.parse(plan.kind !== "task" ? `+${user.phone}` : plan.to);
    if (plan.speech === "local" && !this.settings.localSpeech) throw new Error("Local phone speech is not configured. Choose cloud speech explicitly, or finish local setup.");
    if (to === this.settings.from || !this.settings.countryPrefixes.some(prefix => to.startsWith(`+${prefix}`))) throw new Error("That destination is not enabled in the calling configuration.");
    if (this.reservation(plan.maxSeconds) > this.settings.perCallBudget) throw new Error("That call exceeds the configured per-call voice allowance.");
    if (plan.kind === "reminder") { const due = zonedToUtc(plan.when, user.timezone).getTime(); if (!Number.isFinite(due) || due <= this.now()) throw new Error("Choose a future local reminder time."); }
    const job: z.infer<typeof jobSchema> = { id: `C${++this.state.next}`, owner: user.id, source, signature, to, plan,
      opening: plan.kind === "announcement" ? `Hi, this is your AI assistant. ${plan.text} Goodbye.` : plan.kind === "personal" ? "Hi, this is your AI assistant. Open WhatsApp for your call code. Enter its eight digits here, then press hash." : `Hi, I'm an AI assistant calling about a request. Is now a good time?`, timezone: user.timezone,
      policy: this.policy, createdAt: this.now(), phase: { state: "presenting" } };
    this.state.jobs.push(job); this.persist();
    return { ok: true, id: job.id, text: this.preview(job) };
  }
  private validateApproval(job: z.infer<typeof jobSchema>, evidence: ApprovalEvidence): void {
    if (!evidence.private || !evidence.plain || evidence.forwarded || evidence.audio || evidence.id === job.source || evidence.at > this.now() + 30_000) throw new Error("Use a fresh, direct typed approval in your private WhatsApp chat.");
    if (job.phase.state === "pending" && (evidence.at <= job.phase.shownAt || this.now() - job.phase.shownAt > 30 * 60_000)) throw new Error("That approval is too early or expired. Review a fresh preview, then reply with its call ID.");
  }
  private checkBudget(seconds: number): void {
    if (this.active()) throw new Error("Another call is active or its outcome is uncertain. Check /calls before placing another.");
    const today = new Date(this.now()).toISOString().slice(0, 10);
    const used = this.state.attempts.filter(a => new Date(a.startedAt).toISOString().startsWith(today)).reduce((sum, a) => sum + a.reserved, 0);
    if (this.reservation(seconds) > this.settings.perCallBudget || used + this.reservation(seconds) > this.settings.dailyBudget + 1e-9) throw new Error("The configured voice allowance is exhausted. No call was submitted.");
  }
  private reserve(job: z.infer<typeof jobSchema>): CallAttempt {
    if (this.state.attempts.length >= 2000) throw new Error("Calling history is full.");
    const attempt: CallAttempt = { id: `${job.id}-${randomBytes(8).toString("hex")}`, job: job.id, owner: job.owner, nonce: randomBytes(24).toString("base64url"),
      to: job.to, goal: job.plan.kind === "announcement" ? job.plan.text : job.plan.goal, opening: job.opening, kind: job.plan.kind, speech: job.plan.speech, maxSeconds: job.plan.maxSeconds,
      startedAt: this.now(), reserved: this.reservation(job.plan.maxSeconds), progress: { state: "submitting" }, cancelRequested: false, lastSequence: -1 };
    this.state.attempts.push(attempt); this.persist(); return attempt;
  }
  private async submit(attempt: CallAttempt): Promise<void> {
    try {
      const user = this.authorize(attempt.owner);
      if ((attempt.kind === "personal" || attempt.kind === "announcement") && `+${user.phone}` !== attempt.to) throw new CallRejected("Owner number changed.");
      if (attempt.cancelRequested) { attempt.progress = { state: "ended", status: "cancelled-before-submission" }; this.persist(); return; }
      const result = await this.provider.create(attempt);
      this.bind(attempt, { accountSid: this.settings.accountSid, from: this.settings.from, to: attempt.to, sid: result.sid });
      if (attempt.progress.state !== "ended" && (attempt.progress.state !== "bound" || statusOrder(result.status) >= statusOrder(attempt.progress.status))) {
        attempt.progress = terminal.has(result.status) ? { state: "ended", sid: result.sid, status: result.status } : { state: "bound", sid: result.sid, status: result.status };
      }
      this.persist();
      if (attempt.cancelRequested) await this.stop(attempt);
    } catch (error) {
      if (attempt.progress.state === "submitting") attempt.progress = error instanceof CallRejected ? { state: "ended", status: "rejected" } : { state: "unknown" };
      this.event(attempt.owner, `${attempt.job}: ${attempt.progress.state === "ended" ? "the call was not started or was rejected" : "call submission could not be verified"}. No redial will be made. Check /calls and the provider console before trying a new request.`);
      try { this.persist(); } catch {}
    }
  }
  private bind(attempt: CallAttempt, identity: CallIdentity): void {
    if (identity.accountSid !== this.settings.accountSid || identity.from !== this.settings.from || identity.to !== attempt.to) throw new Error("Call identity mismatch");
    callSid.parse(identity.sid);
    if ("sid" in attempt.progress && attempt.progress.sid && attempt.progress.sid !== identity.sid) throw new Error("Call ID mismatch");
  }
  attempt(nonce: string): CallAttempt | undefined { return this.state.attempts.find(a => a.nonce === nonce); }
  callback(nonce: string, identity: CallIdentity, status: CarrierStatus, sequence = -1): void {
    const attempt = this.attempt(nonce); if (!attempt) throw new Error("Unknown attempt");
    this.bind(attempt, identity);
    if (attempt.progress.state === "ended") return;
    if (sequence >= 0 && sequence <= attempt.lastSequence && !terminal.has(status)) return;
    if (attempt.progress.state === "bound" && statusOrder(status) < statusOrder(attempt.progress.status)) return;
    attempt.lastSequence = Math.max(attempt.lastSequence, sequence);
    attempt.progress = terminal.has(status) ? { state: "ended", sid: identity.sid, status } : { state: "bound", sid: identity.sid, status };
    if (terminal.has(status)) { delete attempt.session; this.event(attempt.owner, `${attempt.job}: call ${status}. ${attempt.summary ? `Conversation notes: ${attempt.summary}` : "No conversation result was verified."} Carrier completion does not by itself confirm the task succeeded.`); }
    this.persist();
    if (attempt.cancelRequested && !terminal.has(status)) void this.stop(attempt).catch(() => {});
  }
  connect(nonce: string, identity: CallIdentity, session: string): CallAttempt {
    const attempt = this.attempt(nonce); if (!attempt || attempt.progress.state === "ended" || attempt.session || attempt.cancelRequested) throw new Error("Call stream is not available");
    const user = this.authorize(attempt.owner);
    if ((attempt.kind === "personal" || attempt.kind === "announcement") && `+${user.phone}` !== attempt.to) throw new Error("Owner number changed");
    this.bind(attempt, identity);
    attempt.progress = { state: "bound", sid: identity.sid, status: "in-progress" }; attempt.session = session; this.persist();
    return structuredClone(attempt);
  }
  async conversationEnded(nonce: string, summary: string): Promise<void> {
    const attempt = this.attempt(nonce); if (!attempt) return;
    attempt.summary = summary.slice(0, 3500); this.persist();
    if (attempt.progress.state !== "ended") await this.stop(attempt);
  }
  private async stop(attempt: CallAttempt): Promise<void> {
    if (!("sid" in attempt.progress) || !attempt.progress.sid) return;
    try { await this.provider.stop(attempt.progress.sid); }
    catch { if (attempt.progress.state !== "ended") { attempt.progress = { state: "unknown", sid: attempt.progress.sid }; this.persist(); } }
  }
  async tick(): Promise<void> {
    for (const job of this.state.jobs) if (job.phase.state === "scheduled" && job.phase.nextAt <= this.now() && job.plan.kind === "reminder") {
      const due = job.phase.nextAt;
      const next = nextDue({ due: new Date(due).toISOString(), repeat: job.plan.repeat, timeZone: job.timezone }, this.now());
      job.phase = next ? { state: "scheduled", nextAt: Date.parse(next) } : { state: "approved" };
      const user = this.owner(job.owner);
      try {
        if (!user?.owner || `+${user.phone}` !== job.to || job.policy !== this.policy) { job.phase = { state: "cancelled" }; throw new Error("access or configuration changed"); }
        if (this.now() - due > 5 * 60_000) throw new Error("missed while offline");
        this.checkBudget(job.plan.maxSeconds);
        const attempt = this.reserve(job); void this.submit(attempt);
      } catch { this.event(job.owner, `${job.id}: this reminder-call occurrence was skipped because it was late, busy, over allowance or its access changed. It will not be redialed.`); this.persist(); }
    }
    for (const attempt of this.state.attempts.filter(a => a.progress.state !== "ended" && "sid" in a.progress && a.progress.sid)) {
      if (!("sid" in attempt.progress) || !attempt.progress.sid) continue;
      try { const found = await this.provider.lookup(attempt.progress.sid); this.callback(attempt.nonce, { accountSid: this.settings.accountSid, from: this.settings.from, to: attempt.to, sid: found.sid }, found.status); }
      catch {}
    }
  }
  private status(owner: string): string {
    const jobs = this.state.jobs.filter(j => j.owner === owner).slice(-12);
    if (!jobs.length) return "No call requests or call reminders are saved.";
    return jobs.map(j => { const a = this.state.attempts.findLast(a => a.job === j.id); return `${j.id}: ${j.phase.state === "scheduled" ? `reminder scheduled for ${friendlyTime(new Date(j.phase.nextAt), j.timezone)}` : j.phase.state}${a ? `; latest attempt ${a.progress.state}${"status" in a.progress ? ` (${a.progress.status})` : ""}${a.summary ? `; ${a.summary.slice(0, 400)}` : ""}` : "; no dial attempt"}`; }).join("\n");
  }
}
