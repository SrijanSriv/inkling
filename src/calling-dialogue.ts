import { randomBytes } from "node:crypto";
import { PhoneConversation, type PhoneModel, type PhoneTurn } from "./calling-conversation.js";
import type { CallAttempt } from "./calling.js";
import { ownerCallRequest } from "./calling-owner.js";

export interface CallDialogue {
  acceptsSpeech(): boolean;
  prompt(text: string, warning?: string): Promise<PhoneTurn | undefined>;
  pause(): void;
  interrupt(heard?: string): void;
  digit(digit: string): Promise<PhoneTurn | undefined>;
  close(): string;
}

class PersonalCall implements CallDialogue {
  private controller?: AbortController;
  private generation = 0;
  private closed = false;
  private unlocked = false;
  private ready: ReturnType<typeof ownerCallRequest>;
  constructor(private attempt: CallAttempt, private session: string) {
    this.ready = ownerCallRequest({ action: "open", ...this.identity() });
    void this.ready.catch(() => {});
  }
  private identity() { return { actor: this.attempt.owner, nonce: this.attempt.nonce, session: this.session }; }
  acceptsSpeech() { return this.unlocked && !this.closed; }
  pause() { this.generation++; this.controller?.abort(); }
  interrupt() { this.pause(); }
  async digit(digit: string): Promise<PhoneTurn | undefined> {
    if (this.closed || this.unlocked) return;
    await this.ready;
    const reply = await ownerCallRequest({ action: "digit", ...this.identity(), digit });
    if (reply.state === "rejected") return { say: "I couldn't verify this private call. Goodbye.", end: true, notes: "Private call verification failed." };
    if (reply.state !== "unlocked") return;
    this.unlocked = true;
    return { say: "You're connected to Ellie. What would you like to talk about?", end: false, notes: "Owner authenticated by the call keypad." };
  }
  async prompt(text: string, warning?: string): Promise<PhoneTurn | undefined> {
    if (this.closed) return;
    const setup = await this.ready;
    if (setup.state === "rejected") return { say: "The private conversation is unavailable. Goodbye.", end: true, notes: "Personal call unavailable." };
    if (!this.unlocked) return;
    if (/^(?:bye|goodbye|hang up|end (?:the )?call|stop calling)[.!\s]*$/i.test(text.trim())) return { say: "Goodbye.", end: true, notes: "Owner ended the conversation." };
    this.pause(); const generation = this.generation, controller = this.controller = new AbortController();
    try {
      const reply = await ownerCallRequest({ action: "turn", ...this.identity(), id: randomBytes(16).toString("hex"), text, warning }, controller.signal);
      if (this.closed || generation !== this.generation || controller.signal.aborted) return;
      if (reply.state !== "reply" || !reply.text) throw new Error("No personal call response");
      return { say: reply.text, end: false, notes: "Personal conversation processed by the owner's existing assistant. Audio delivery is not independently verified." };
    } catch (error) { if (this.closed || generation !== this.generation || controller.signal.aborted) return; throw error; }
  }
  close(): string {
    if (!this.closed) { this.closed = true; this.pause(); void ownerCallRequest({ action: "close", ...this.identity() }).catch(() => {}); }
    return this.unlocked ? "Personal conversation ended. Its turns remain in the owner's encrypted assistant history; no transcript was copied into call notes." : "No personal context was unlocked.";
  }
}

export function callDialogue(attempt: CallAttempt, session: string, model?: PhoneModel): CallDialogue {
  if (attempt.kind === "personal") return new PersonalCall(attempt, session);
  if (attempt.kind === "announcement") return { acceptsSpeech: () => false, prompt: async () => undefined,
    digit: async () => undefined, pause: () => {}, interrupt: () => {},
    close: () => "Spoken-message call ended. This does not confirm the recipient heard it." };
  const conversation = new PhoneConversation(attempt, model);
  return { acceptsSpeech: () => true, prompt: (text, warning) => warning ? Promise.resolve({ say: "Could you repeat that in a shorter sentence?", end: false, notes: "Recognition was uncertain; no task action was inferred." }) : conversation.prompt(text),
    pause: () => conversation.pause(), interrupt: heard => conversation.interrupt(heard), close: () => conversation.close(), digit: async () => undefined };
}
