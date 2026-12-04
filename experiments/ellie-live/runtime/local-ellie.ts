// Path "gemini": inkling's own agent turn, run in this process on the Mac against a separate data folder, with no
// WhatsApp. Each turn is a "microphone" turn, so respond() applies its voice rules: no confirm_send, no approvals,
// no access changes. Anything that would need WhatsApp (reminders, images, sign-in links) is refused with that
// reason, and a draft left waiting for a yes is dropped and reported, because there is no chat to type the yes in.
import type { EllieTurn, EnqueueTurn } from "./ellie-backend.ts";

// The slices of inkling this path uses, passed in so tests can stub the model.
export type Inkling<User, Chat, Actions> = {
  owner: User & { id: string };
  respond: (chat: Chat, batch: { source: "microphone"; requestId: string; text: string; images: []; at: Date }[], actions: Actions) => Promise<string>;
  chat: (owner: User) => Chat;
  /** True when a draft is now waiting for this person's yes; also forgets it. */
  takeDraft: (userId: string, since: number) => boolean;
};

export class NeedsWhatsApp extends Error {}

const refuse = (what: string) => async (): Promise<never> => {
  throw new NeedsWhatsApp(`${what} needs WhatsApp, which the gemini path does not connect`);
};

/** Chat actions with no WhatsApp: text the agent sends to this chat becomes part of the reply; the rest refuses. */
export function offlineActions(sent: string[]) {
  return {
    react: async () => {},
    poll: async (question: string, options: string[]) => void sent.push(`${question} (${options.join(" / ")})`),
    sendGoogleLink: refuse("Google sign-in"),
    pollResults: () => "No polls on this path.",
    peopleChanged: () => {},
    setGroupOpen: () => {},
    send: async (text: string) => void sent.push(text),
    sendPrivate: async (text: string) => void sent.push(text),
    sendImage: refuse("Sending an image"),
    sendDocument: refuse("Sending a document"),
    resendMedia: refuse("Resending media"),
    linkPersonal: refuse("Linking WhatsApp"),
    setLocation: refuse("Saving a location"),
    reminders: {
      add: () => { throw new NeedsWhatsApp("Reminders need WhatsApp, which the gemini path does not connect"); },
      list: () => "No reminders on this path: it has no WhatsApp to deliver them.",
      cancel: () => "No reminders on this path.",
    },
  };
}

export function localEnqueue<User, Chat, Actions>(inkling: Inkling<User, Chat, Actions>, actions: (sent: string[]) => Actions): EnqueueTurn {
  // One turn at a time, like the per-chat queue, so a revision never interleaves with its predecessor's history.
  let chain: Promise<unknown> = Promise.resolve();
  return (turn: EllieTurn) => {
    const run = chain.then(async () => {
      if (turn.signal.aborted) throw new Error("cancelled before it started");
      const sent: string[] = [];
      const started = Date.now();
      const reply = await inkling.respond(inkling.chat(inkling.owner),
        [{ source: "microphone", requestId: turn.requestId, text: turn.text, images: [], at: new Date() }], actions(sent));
      const parts = [...sent, reply].filter((s) => s.trim());
      if (inkling.takeDraft(inkling.owner.id, started)) parts.push("Nothing was sent: approving needs a typed yes in WhatsApp, which the gemini path does not connect.");
      if (!parts.length) throw new Error("Ellie finished the turn without a reply");
      return parts.join("\n\n");
    });
    chain = run.catch(() => {});
    // A cancel answers at once; a turn already running finishes in the background and its reply is dropped.
    return new Promise<string>((resolve, reject) => {
      const abort = () => reject(new Error("cancelled"));
      if (turn.signal.aborted) return abort();
      turn.signal.addEventListener("abort", abort, { once: true });
      run.then(resolve, reject).finally(() => turn.signal.removeEventListener("abort", abort));
    });
  };
}

/** Loads the real inkling modules. Call only after the environment points INKLING_DATA_DIR at the Mac's own folder. */
export async function loadLocalEllie(): Promise<EnqueueTurn> {
  const [{ respond }, { getUsers }, { drafts }] = await Promise.all([
    import("../../../src/agent.ts"), import("../../../src/config.ts"), import("../../../src/drafts.ts"),
  ]);
  const owner = getUsers().find((u) => u.owner);
  if (!owner) throw new Error("the gemini path's users.json has no owner (owner: true)");
  return localEnqueue({
    owner,
    respond: (chat, batch, actions) => respond(chat as never, batch, actions as never),
    chat: (u) => ({ id: u.id, user: u }),
    takeDraft: (id, since) => {
      const d = drafts.get(id);
      if (!d || d.createdAt < since) return false;
      drafts.delete(id);
      return true;
    },
  }, offlineActions);
}
