import twilio from "twilio";
import { z } from "zod";
import { CallRejected, type CallAttempt, type CallIdentity, type CallProvider, type CarrierStatus } from "./calling.js";
import type { CallingSettings } from "./calling-types.js";
import { localCallReady } from "./calling-speech.js";
import { ownerCallRequest } from "./calling-owner.js";
import { speechText } from "./speech-gateway.js";

const status = z.enum(["queued", "initiated", "ringing", "in-progress", "completed", "busy", "failed", "no-answer", "canceled"]);
const spokenLanguage = z.enum(["en-US", "en-GB", "en-IN", "hi-IN"]);
export class TwilioCalls implements CallProvider {
  private client;
  readonly origin: string;
  constructor(readonly settings: CallingSettings) {
    this.origin = new URL(settings.publicUrl).origin;
    this.client = twilio(settings.accountSid, settings.authToken, { autoRetry: false, timeout: 15_000, logLevel: "silent" });
  }
  endpoint(attempt: CallAttempt, route: "status" | "voice" | "end" | "relay" | "media"): string {
    const url = `${this.origin}/calls/${attempt.nonce}/${route}`;
    return route === "relay" || route === "media" ? url.replace(/^https:/, "wss:") : url;
  }
  async check(): Promise<void> {
    const numbers = await this.client.incomingPhoneNumbers.list({ phoneNumber: this.settings.from, limit: 1 });
    if (!numbers.some(n => n.phoneNumber === this.settings.from && n.capabilities.voice)) throw new Error("The configured caller number must belong to this account and support voice.");
    const balance = await this.client.balance.fetch();
    if (balance.currency.toUpperCase() !== "USD") throw new Error("Calling allowances currently require a USD-billed Twilio account.");
  }
  async create(attempt: CallAttempt): Promise<{ sid: string; status: CarrierStatus }> {
    if (attempt.kind === "announcement" && attempt.speech === "cloud" && !spokenLanguage.safeParse(this.settings.language).success) {
      throw new CallRejected("Cloud spoken-message calls currently support English or Hindi locales only. No call was started.");
    }
    if (attempt.kind === "personal") {
      try { if ((await ownerCallRequest({ action: "health" })).state !== "ready") throw new Error(); }
      catch { throw new CallRejected("The owner's assistant is unavailable. No call was started."); }
    }
    if (attempt.speech === "local") {
      if (!this.settings.localSpeech) throw new CallRejected("Local phone speech is disabled.");
      if (!speechText(attempt.opening)) throw new CallRejected("The approved opening cannot be spoken faithfully by the configured local voice. No call was started.");
      await localCallReady();
    }
    try {
      const quote = await this.client.pricing.v2.voice.numbers(attempt.to).fetch({ originationNumber: this.settings.from });
      const prices = quote.outboundCallPrices.map(p => Number(z.string().regex(/^\d+(?:\.\d+)?$/).parse(p.currentPrice)));
      if (quote.priceUnit.toUpperCase() !== "USD" || !prices.length || Math.max(...prices) + this.settings.relayRatePerMinute > this.settings.ratePerMinute + 1e-9) throw new Error();
    } catch { throw new CallRejected("Current destination pricing could not be verified within the configured allowance. No call was submitted."); }
    if (attempt.cancelRequested) throw new CallRejected("The call was cancelled before dialing.");
    try {
      const result = await this.client.calls.create({ to: attempt.to, from: this.settings.from,
        url: this.endpoint(attempt, "voice"), method: "POST", timeout: 30, timeLimit: attempt.maxSeconds, record: false,
        statusCallback: this.endpoint(attempt, "status"), statusCallbackMethod: "POST", statusCallbackEvent: ["initiated", "ringing", "answered", "completed"] });
      return { sid: result.sid, status: status.parse(result.status) };
    } catch (error) {
      if (error instanceof Error && "status" in error && typeof error.status === "number" && error.status >= 400 && error.status < 500) throw new CallRejected("The carrier rejected this call.");
      throw new Error("Call submission outcome is unknown.");
    }
  }
  async stop(sid: string): Promise<void> { await this.client.calls(sid).update({ status: "completed" }); }
  async lookup(sid: string): Promise<{ sid: string; status: CarrierStatus }> {
    const found = await this.client.calls(sid).fetch(); return { sid: found.sid, status: status.parse(found.status) };
  }
  verified(signature: string, requestPath: string, body: Record<string, string>, websocket = false): boolean {
    if (!signature || !/^\/calls\/[A-Za-z0-9_-]{32}\/(?:voice|status|end|relay|media)$/.test(requestPath)) return false;
    const canonical = `${this.origin}${requestPath}`;
    // Twilio's WebSocket upgrade is validated against its original wss URL. No forwarded host is trusted.
    return twilio.validateRequest(this.settings.authToken, signature, websocket ? canonical.replace(/^https:/, "wss:") : canonical, body);
  }
  twiml(attempt: CallAttempt): string {
    const xml = new twilio.twiml.VoiceResponse();
    if (attempt.kind === "announcement" && attempt.speech === "cloud") {
      xml.say({ language: spokenLanguage.parse(this.settings.language) }, attempt.opening); xml.hangup(); return xml.toString();
    }
    if (attempt.speech === "local") {
      xml.connect({ action: this.endpoint(attempt, "end"), method: "POST" }).stream({ url: this.endpoint(attempt, "media") })
        .parameter({ name: "attempt", value: attempt.nonce });
      xml.hangup(); return xml.toString();
    }
    const relay = xml.connect({ action: this.endpoint(attempt, "end"), method: "POST" }).conversationRelay({
      url: this.endpoint(attempt, "relay"), welcomeGreeting: attempt.opening, language: this.settings.language,
      interruptible: "speech", preemptible: true, applicationReconnect: false,
      ...(attempt.kind === "personal" ? { dtmfDetection: true, welcomeGreetingInterruptible: "none" } : {}),
    });
    relay.parameter({ name: "attempt", value: attempt.nonce });
    xml.hangup(); return xml.toString();
  }
  identity(body: Record<string, string>): CallIdentity {
    return { accountSid: body.AccountSid, from: body.From, to: body.To, sid: body.CallSid };
  }
}
