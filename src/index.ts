import { feedbackBoundary, handleFeedback } from "./feedback.js";
import { recordIssue, startReliabilityRetention } from "./reliability-store.js";
import { commandHelp } from "./command-help.js";
import { callMessage, callingAvailable, callingBoundary, requestCall } from "./calling-client.js";
import { startOwnerCallBridge, type OwnerPhoneTurn } from "./calling-owner.js";
import { speechText } from "./speech-gateway.js";
import { startCommandAnnouncements } from "./command-announcements.js";
import { articleAudio, articleAudioEnabled, createArticleOffer, articleOfferFor, articleOfferYes, articleOfferFollowup, isArticleOfferId } from "./article-audio.js";
import { shoppingErrorReply } from "./shopping-replies.js";
import { householdCheckout, shoppingApprovalCandidate } from "./household-checkout.js";
import { instamartEnabled } from "./instamart.js";
import { householdShoppingAccess, householdShopStatus, controlHouseholdBasket } from "./household-shopping.js";
import { resetTweetMemory, startTweetEditor, tweetsEnabled } from "./tweets.js";
import { acknowledgeLinkDelivery, linkWorkflowCandidate, reserveLink, runLinkWorkflow } from "./link-workflow.js";
import { startCodingNotifications } from "./coding.js";
import { config, findUserByPhone, getUsers, phonesOf, type User } from "./config.js";
import { draftVoiceTurn, recordVoiceTurn, warmVoiceTurn, respond, type Chat, type ChatActions, type Incoming } from "./agent.js";
import { disconnectGoogle, googleAccounts, googleConfigured, googleConnectEnabled, googleConnectLink, serviceNames } from "./google.js";
import { guestMessage, isGuest } from "./guests.js";
import { keepAlive, keepPending, startedPending, takePending, waitForHandover } from "./handoff.js";
import { log } from "./log.js";
import { addPerson, isDeclined, listPeople, noteWaiting, removePerson, setUserLocation, takeWaitingFor, waitingList } from "./people.js";
import { pollResults } from "./polls.js";
import { addReminder, cancelReminder, listReminders, startReminders } from "./reminders.js";
import { appendHistory, clearHistory, encryptStoredChats, groupOpen, loadMemory, setGroupOpen } from "./store.js";
import { bubbles } from "./text.js";
import { adminLink, startWeb } from "./web.js";
import { botPhone, groupInfo, link, markRead, releaseWhatsApp, nameCall, react, resendMedia, sendImage, sendDocument, sendPoll, sendText, sendVoiceNote, setPersonLookup, setAudioAccess, showTyping, startWhatsApp, type InboundMessage } from "./whatsapp.js";
import { startOperationNotifications } from "./operations.js";
import { startReadingNotifications } from "./reading-sharing.js";
import { mailReviewEnabled, startMailReview } from "./mail-review.js";
import { microphoneLink, microphoneReply, microphoneMuteSwitch, microphonePhysicalMuted, startMicrophone } from "./microphone.js";
import { speak } from "./voice.js";
import { RoomSpeech } from "./room-speech.js";
import { liveStarted, settleLive, startLiveTurns } from "./live-turns.js";
import { voiceErrorText } from "./voice-intake.js";
import { startScheduler, type RunJob } from "./schedule.js";
import { startChanges } from "./changes.js";
import { startMemoryUpkeep } from "./memory.js";
import { autoReplyFor } from "./auto-replies.js";
import { linkPersonal as startLinking, personalConnected, setBotPhone, startPersonalWorker, unlinkPersonal } from "./personal.js";
import { startAnalytics, stopAnalytics } from "./analytics.js";
import type { WAMessageKey } from "baileys";

type MessageQueued = { msg: InboundMessage; user: User; workflow?: boolean };
type Queued = MessageQueued | { phone: OwnerPhoneTurn; resolve: (text: string) => void; reject: (error: Error) => void; enqueuedAt: number };

// Messages that arrive while the assistant is still working on a chat's last one get answered together.
const queues = new Map<string, { busy: boolean; pending: Queued[] }>();
let ownerCallBridge: { close: () => void } | undefined;
const roomSpeech = new RoomSpeech({muted:microphonePhysicalMuted});
for(const signal of ["SIGTERM","SIGINT"] as const)process.once(signal,()=>roomSpeech.interrupt());

// Group messages that weren't for the assistant, kept briefly (in memory only) so it can follow the conversation.
const groupContext = new Map<string, string[]>();

/** Someone in an open group who isn't on the list: no private chat, no Google, just this group. */
function guest(msg: InboundMessage): User {
  const admin = getUsers().find((u) => u.admin);
  return { id: `guest-${msg.phone ?? "unknown"}`, name: msg.senderName, phone: msg.phone ?? "", otherPhones: [], timezone: admin?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, admin: false, owner: false };
}

const feedbackWords = (msg: InboundMessage) => (msg.typedText ?? msg.text).replace(new RegExp(`^\\s*(@\\S+|${nameCall().source})[\\s,:]*`, "i"), "").trim();

const groupId = (chatJid: string) => `group-${chatJid.split("@")[0].replace(/[^a-z0-9-]/gi, "")}`;

/** Someone on the list is in this group. Open-by-default only ever applies then, so a stranger can't add the assistant to their own group to skip the waiting list. */
const hasListedMember = (phones: string[]) => getUsers().some((u) => phonesOf(u).some((p) => phones.includes(p)));

/** Whether everyone in a group can talk to the assistant: what an admin set there, or else INKLING_OPEN_GROUPS when someone on the list is in it. */
async function groupIsOpen(chatJid: string): Promise<boolean> {
  return groupOpen(groupId(chatJid)) ?? (config.openGroups && hasListedMember((await groupInfo(chatJid)).phones));
}

/** Message ids already handled, since one can come twice around a restart (kept for later, and redelivered). */
const seenIds = new Set<string>();
/** Set when a newer copy is taking over (handoff.ts): messages are kept for it instead of answered here. */
let handingOver = false;

function onMessage(msg: InboundMessage): void {
  if (msg.key.id) {
    if (seenIds.has(msg.key.id)) return;
    seenIds.add(msg.key.id);
    if (seenIds.size > 5000) seenIds.delete(seenIds.values().next().value!);
  }
  if (handingOver) return keepPending(msg);
  const user = msg.phone ? findUserByPhone(msg.phone) : undefined;
  if (msg.source === "microphone") {
    if (user && !isGuest(user) && !msg.group) enqueue(msg, user);
    return;
  }

  // Auto-replies fire on every message in a chat that has them (groups: anyone's message, addressed or not).
  const chatId = msg.group ? groupId(msg.chatJid) : user?.id;
  const auto = chatId && !msg.audioError ? autoReplyFor(chatId, msg.text) : undefined;
  if (auto) {
    const sent = auto.photo ? sendImage(msg.chatJid, auto.photo, auto.text) : sendText(msg.chatJid, auto.text ?? "");
    sent.catch((err) => log.warn({ err }, "couldn't send an auto-reply"));
  }

  if (chatId && user && !msg.images.length && msg.key.id && linkWorkflowCandidate(chatId, user.id, msg.text, msg.plainText !== false)) {
    if (reserveLink(chatId, user.id, msg.key.id)) enqueue(msg, user, true);
    // A duplicate or rate-limited workflow message must not fall through to ordinary dispatch.
    return;
  }

  if (user && feedbackBoundary((msg.typedText ?? msg.text).replace(new RegExp(`^\\s*(@\\S+|${nameCall().source})[\\s,:]*`, "i"), ""), msg.replyToId)) return enqueue(msg, user);

  if (msg.group) {
    const context = () => {
      if (msg.text) groupContext.set(msg.chatJid, [...(groupContext.get(msg.chatJid) ?? []), `${user?.name ?? msg.senderName}: ${msg.text}`].slice(-20));
    };
    if (!msg.group.addressed) return context();
    if (user) return enqueue(msg, user);
    // In an open group, people who aren't on the list can talk to the assistant too (in that group only).
    void groupIsOpen(msg.chatJid)
      .then((open) => {
        if (open) return enqueue(msg, guest(msg));
        context();
        log.info({ phone: msg.phone }, "ignoring group message from a number not in users.json");
      })
      .catch((err) => log.warn({ err }, "couldn't check whether a group is open"));
    return;
  } else if (!user) {
    // With INKLING_GUEST_MESSAGES set, strangers can try the assistant as a guest (guests.ts): everyday help, up to that
    // many messages a day, then a pointer to running their own. Past the hourly cap on new guests, or their daily
    // limit, code answers once instead. Anyone an admin declined is ignored.
    if (config.guestMessages > 0 && msg.phone) {
      if (isDeclined(msg.phone)) return;
      const turn = guestMessage(msg.phone);
      if (!turn.ok) {
        if (turn.say) void answerLikeAPerson(msg, [turn.say], false).catch((err) => log.warn({ err }, "couldn't answer a guest"));
        return;
      }
      const visitor = guest(msg);
      if (turn.note) guestNotes.set(visitor.id, turn.note);
      return enqueue(msg, visitor);
    }
    // Otherwise strangers go on the waiting list (an admin approves them with /waitlist). They're told what inkling is
    // and their place in the queue, by code (never the model), and at most once a day so it doesn't turn into a chat.
    log.info({ phone: msg.phone, name: msg.senderName }, "waiting list message from a number not in users.json");
    const reply = msg.phone && msg.text ? noteWaiting(msg.phone, msg.senderName, msg.chatJid, msg.text) : undefined;
    if (reply) void answerLikeAPerson(msg, reply).catch((err) => log.warn({ err }, "couldn't answer someone on the waiting list"));
    return;
  }
  enqueue(msg, user);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const between = (min: number, max: number) => min + Math.random() * (max - min);

/**
 * Waiting list replies arrive the way a person's would, not the instant a message lands: read after half a minute
 * to a couple of minutes, then a few seconds of typing before each bubble. If they were let in or declined in the
 * meantime, nothing is sent.
 */
async function answerLikeAPerson(msg: InboundMessage, bubbles: string[], waiting = true): Promise<void> {
  await pause(between(30_000, 150_000));
  if (!msg.phone || findUserByPhone(msg.phone) || (waiting && !waitingList().some((w) => w.phone === msg.phone))) return;
  await markRead(msg.key).catch(() => {});
  for (const text of bubbles) {
    await pause(between(1_500, 4_000));
    const stopTyping = showTyping(msg.chatJid);
    await pause(Math.min(9_000, 2_000 + text.length * 25));
    stopTyping();
    await sendText(msg.chatJid, text);
  }
}

/** Short, single-part, no links or code: fine to say out loud instead of typing. */
const speakable = (reply: string) => !!reply && reply.length <= 400 && bubbles(reply).length === 1 && !/https?:\/\/|`/.test(reply);

/** A note to send a guest after their next reply (the heads-up near their daily limit), by chat key. */
const guestNotes = new Map<string, string>();

function enqueue(msg: InboundMessage, user: User, workflow = false): void {
  const key = msg.group ? groupId(msg.chatJid) : user.id;
  const queue = queues.get(key) ?? { busy: false, pending: [] };
  queues.set(key, queue);
  queue.pending.push({ msg, user, workflow });
  keepPending(msg); // on disk until its turn starts, so a restart before then doesn't lose it
  if (!queue.busy) void drain(key, queue);
}

/**
 * A newer copy of inkling wants WhatsApp (a deploy): stop starting replies, finish the ones in progress (45 seconds
 * at most), then let go. Messages not started yet stay on disk for the new copy to answer.
 */
async function handOver(): Promise<void> {
  handingOver = true;
  ownerCallBridge?.close();
  log.info("a newer copy is starting: finishing replies in progress, then handing over WhatsApp");
  const until = Date.now() + 45_000;
  while ([...queues.values()].some((q) => q.busy) && Date.now() < until) await pause(500);
  for(const [key,q] of queues)if(q.busy)recordIssue(key,"interrupted");
  releaseWhatsApp();
}

async function drain(key: string, queue: { busy: boolean; pending: Queued[] }): Promise<void> {
  queue.busy = true;
  while (queue.pending.length && !handingOver) {
    // Workflow entries use the same serial chat queue, but never mix with human requests.
    const first = queue.pending[0];
    if ("phone" in first) {
      queue.pending.shift();
      try {
        const input = first.phone, user = getUsers().find(u => u.id === input.owner && u.owner);
        if (!user || Date.now() - first.enqueuedAt > 15000 || !await input.valid()) throw new Error("Personal call turn expired");
        const chat = { id: user.id, user }, jid = `${user.phone}@s.whatsapp.net`;
        const actions = chatActions(chat, jid);
        const reply = await respond(chat, [{ source: "phone", requestId: `PHONE${input.id}`, text: input.text, images: [], at: new Date(),
          microphone: { doneAt: first.enqueuedAt, transcriptionMs: 0, warning: input.warning } }], actions, undefined, { signal: input.signal, valid: input.valid });
        if (!await input.valid() || !reply) throw new Error("Personal call turn interrupted");
        const spoken = speechText(reply);
        if (spoken) first.resolve(spoken);
        else { await sendReply(jid, reply); first.resolve("I've sent the full answer to your private WhatsApp so you can read it there."); }
      } catch { first.reject(new Error("Personal call turn unavailable")); }
      continue;
    }
    if (first.msg.audioError) {
      queue.pending.shift();
      startedPending([first.msg]);
      try { await sendReply(first.msg.chatJid, voiceErrorText(first.msg.audioError)); }
      catch { log.warn("voice failure notice could not be sent"); }
      continue;
    }
    if (first.workflow) {
      queue.pending.shift();
      const { msg, user } = first;
      let delivered = false;
      try {
        const members = msg.group ? async () => {
          const info = await groupInfo(msg.chatJid, true);
          return getUsers().filter(u => phonesOf(u).some(phone => info.phones.includes(phone))).map(u => u.id);
        } : undefined;
        const reply = await runLinkWorkflow(key, user.id, msg.key.id!, msg.text, members);
        if (!reply) delivered = true; // Expired, revoked or already acknowledged work is terminal.
        if (reply) {
          await sendReply(msg.chatJid, reply);
          acknowledgeLinkDelivery(key, user.id, msg.key.id!, msg.text);
          delivered = true;
          if(articleAudioEnabled()&&reply.includes("\nSaved to "))await sendArticleOffer(key,msg.chatJid,msg.text.trim());
        }
      } catch { recordIssue(key,"link_delivery_failed"); log.warn({ chat: key }, "link workflow delivery failed"); }
      finally { if (delivered) startedPending([msg]); }
      continue;
    }
    const boundary = queue.pending.findIndex(item => "phone" in item || item.workflow || feedbackBoundary(feedbackWords(item.msg), item.msg.replyToId) || isArticleOfferId(item.msg.replyToId) || item.msg.audioError || item.msg.source === "microphone" || shoppingApprovalCandidate(item.msg.typedText??item.msg.text) || callingBoundary(item.msg.typedText??item.msg.text));
    const batch = queue.pending.splice(0, first.msg.source === "microphone" || feedbackBoundary(feedbackWords(first.msg), first.msg.replyToId) || isArticleOfferId(first.msg.replyToId) || shoppingApprovalCandidate(first.msg.typedText??first.msg.text) || callingBoundary(first.msg.typedText??first.msg.text) ? 1 : boundary < 0 ? queue.pending.length : boundary)
      .map(item => { if ("phone" in item) throw new Error("Phone turns cannot be batched with WhatsApp messages"); return item; });
    startedPending(batch.map((b) => b.msg));
    const { msg: last, user } = batch.at(-1)!;
    const { chatJid } = last;
    if (last.source !== "microphone") await markRead(last.key).catch(() => {});

    const chat: Chat = last.group ? await groupChat(key, chatJid, user) : { id: key, user };
    if (last.group) groupContext.delete(chatJid); // folded into this turn's saved history

    let articleFollowup:string|undefined;
    if(batch.length===1&&isArticleOfferId(last.replyToId)&&articleOfferYes(last.typedText??last.text)){
      try{
        const offer=articleOfferFor(key,last.replyToId);
        if(!offer||Date.now()-offer.at>86400000)throw new Error("That voice offer has expired. Ask me for a voice deep dive and include the article link again.");
        if(!last.plainText||last.forwarded)throw new Error("Please reply directly to the offer with yes, rather than forwarding it.");
        const actions=chatActions(chat,chatJid,last.key);
        const note=await articleAudio.start(key,user.id,last.key.id!,offer.url,"",offer.url,{send:actions.send,voice:actions.sendVoice!,allowed:actions.articleVoiceAllowed!});
        if(note.startsWith("That voice"))await sendReply(chatJid,note);
        articleFollowup=articleOfferFollowup(last.typedText??last.text);
        if(articleFollowup)articleFollowup=`About this article: ${offer.url}\n${articleFollowup}`;
      }catch(error){await sendReply(chatJid,error instanceof Error?error.message:"I couldn’t start the voice walkthrough.");}
      if(!articleFollowup)continue;
    }

    // In groups, commands come after the mention: "@inkling /memory" or "inkling /reset".
    const command =
      batch.length === 1
        ? last.text.replace(new RegExp(`^\\s*(@\\S+|${nameCall().source})[\\s,:]*`, "i"), "").trim().toLowerCase().replace(/\s+/g, " ")
        : "";
    if (batch.length === 1 && last.source !== "microphone" && !isGuest(user)) {
      const words = (last.typedText ?? last.text).replace(new RegExp(`^\\s*(@\\S+|${nameCall().source})[\\s,:]*`, "i"), "").trim();
      try {
        const handled = await handleFeedback({ actor:user.id, chat:key, text:words, id:last.key.id??"", at:last.at.getTime(), group:!!last.group, plain:last.plainText===true, forwarded:!!last.forwarded, replyToId:last.replyToId, quoteTopic:last.feedbackTopic },
          async (text,id) => { const current=getUsers().find(u=>u.id===user.id); if(!current)throw new Error("Access changed"); await sendText(`${current.phone}@s.whatsapp.net`,text,id); },true);
        if(handled) { if(last.group)await sendText(chatJid,"I've sent the feedback details privately. Nothing is shared with Codex without your approval there."); continue; }
      } catch { if(feedbackBoundary(words,last.replyToId)){await sendText(chatJid,"The private feedback list is unavailable. Nothing was shared; please try again later.");continue;} }
    }
    const shoppingWords=(last.typedText??last.text).replace(new RegExp(`^\\s*(@\\S+|${nameCall().source})[\\s,:]*`,"i"),"").trim();
    if (batch.length === 1 && callingBoundary(shoppingWords)) {
      let reply: string;
      try { reply = await callMessage(user.id, key, shoppingWords, { id: last.key.id ?? "", at: last.at.getTime(), plain: last.plainText === true,
        forwarded: !!last.forwarded, audio: !!last.audioOrigin || last.source === "microphone", private: !last.group }) ?? "Use /calls for calling status."; }
      catch { reply = "I couldn't verify the calling result. An approved call may still be processing; check /calls before trying again."; }
      await sendReply(chatJid, reply);
      if (!last.group && user.owner) appendHistory(key, [{ role: "user", content: last.text }, { role: "assistant", content: reply }]);
      continue;
    }
    if(batch.length===1&&shoppingApprovalCandidate(shoppingWords)&&instamartEnabled()){
      try{
        const result=await householdCheckout.approve(user.id,key,shoppingWords,{plain:last.plainText===true,forwarded:last.forwarded===true,audio:!!last.audioOrigin||last.source==="microphone",at:last.at.getTime(),id:last.key.id??"",allowed:async()=>{
          const current=getUsers().find(u=>u.id===user.id);if(!last.group||!current)return false;
          const info=await groupInfo(chatJid,true);return phonesOf(current).some(p=>info.phones.includes(p));
        }});
        await sendReply(chatJid,result.text);
        settleLive(last.key.id,result.text);
        if(result.privateText){const current=getUsers().find(u=>u.id===user.id);if(current)await sendText(`${current.phone}@s.whatsapp.net`,result.privateText);}
      }catch(error){const text=shoppingErrorReply(error);settleLive(last.key.id,text,true);await sendReply(chatJid,text);}
      continue;
    }
    if(batch.length===1&&/^\/shopping resolve Z[1-9]\d* not-placed$/i.test(shoppingWords)&&instamartEnabled()){
      try{if(last.plainText!==true||last.forwarded||last.audioOrigin||last.source==="microphone")throw new Error("Reconciliation requires the account holder’s typed message after checking Swiggy.");await sendReply(chatJid,await householdCheckout.reconcile(user.id,key,shoppingWords.split(/\s+/)[2]));}
      catch(error){await sendReply(chatJid,shoppingErrorReply(error));}
      continue;
    }
    const answer = last.source === "microphone" ? undefined : await runCommand(chat, chatJid, command);
    if (answer !== undefined) {
      if (answer) await sendText(chatJid, answer);
      continue;
    }

    const stopTyping = showTyping(chatJid);
    let answerReady=false;
    try {
      const incoming: Incoming[] = batch.map(({ msg, user }) => ({ ...msg, ...(articleFollowup ? {text:articleFollowup} : {}), requestId: msg.key.id || undefined, from: user.name }));
      const agentStarted = Date.now();
      liveStarted(last.key.id);
      const preparation=last.source==="microphone"&&!last.group&&last.key.id?roomSpeech.prepare(user.id,last.key.id):undefined;
      let articleOfferUrl:string|undefined;
      const actions=chatActions(chat,chatJid,last.source === "microphone" ? undefined : last.key);
      actions.offerArticleVoice=(url)=>{articleOfferUrl=url;};
      const reply = await respond(chat, incoming, actions,preparation);
      const agentMs = Date.now()-agentStarted;
      answerReady=true;
      settleLive(last.key.id,reply);
      stopTyping();
      if(last.source==="microphone"&&!last.group&&last.key.id)void roomSpeech.reply(user.id,last.key.id,reply,last.microphone?.doneAt)
        .catch(()=>log.warn("room speech unavailable"));
      // Local transcription uses text replies. Legacy cloud mode may still speak short replies when configured.
      let spoken = false;
      if (config.voiceReplies !== "text" && config.elevenLabsKey && last.text.startsWith("(voice note)") && speakable(reply)) {
        const sound = await speak(reply).catch((err) => log.warn({ err }, "couldn't speak the reply"));
        if (sound) {
          await sendVoiceNote(chatJid, sound);
          spoken = true;
        }
      }
      if (last.source === "microphone" && last.microphone) {
        microphoneReply(user.id,last.key.id!,reply,Date.now()-last.microphone.doneAt,false);
        try {
          await sendReply(chatJid,reply);
          microphoneReply(user.id,last.key.id!,reply,Date.now()-last.microphone.doneAt,true);
        } catch (err) {
          microphoneReply(user.id,last.key.id!,reply,Date.now()-last.microphone.doneAt,false);
          throw err;
        }
      } else if (!spoken) await sendReply(chatJid, reply);
      if(articleOfferUrl&&reply)await sendArticleOffer(key,chatJid,articleOfferUrl);
      if (last.source === "microphone" && last.microphone) log.info({ transcriptionMs: last.microphone.transcriptionMs,
        queueMs: Math.max(0,agentStarted-last.microphone.doneAt-last.microphone.transcriptionMs), agentMs,
        totalMs: Date.now()-last.microphone.doneAt }, "microphone reply completed");
      // A guest near their daily limit gets the heads-up after the reply.
      const note = guestNotes.get(key);
      if (note) {
        guestNotes.delete(key);
        await sendText(chatJid, note);
      }
    } catch (err) {
      stopTyping();
      if(!answerReady&&last.source==="microphone"&&last.key.id)roomSpeech.cancelTurn(user.id,last.key.id);
      recordIssue(chat.id,"reply_failed");
      log.error({ chat: chat.id, err }, "failed to respond");
      const limited = err && typeof err === "object" && "status" in err && err.status === 429;
      const failure = limited ? "My AI provider is limiting requests right now. Please try again later."
        : err && typeof err === "object" && "status" in err && err.status === 503 ? "My AI provider is temporarily overloaded. Your request didn't finish. Please try again shortly."
        : "Something went wrong on my end. Try again in a minute?";
      // The phone speaks the same short explanation instead of failing silently.
      settleLive(last.key.id,failure,false,limited?"The AI provider is rate limiting requests":`Ellie failed to answer: ${err instanceof Error?err.message:String(err)}`);
      let delivered = false;
      await sendText(chatJid, failure).then(()=>{delivered=true;}).catch(() => {});
      if (last.source === "microphone" && last.microphone) microphoneReply(user.id,last.key.id!,failure,Date.now()-last.microphone.doneAt,delivered);
    }
  }
  queue.busy = false;
}

async function groupChat(key: string, chatJid: string, user: User): Promise<Chat> {
  const info = await groupInfo(chatJid);
  const members = getUsers().filter((u) => phonesOf(u).some((p) => info.phones.includes(p)));
  const listed = members.length ? members : getUsers().filter((u) => u.id === user.id);
  const open = groupOpen(key) ?? (config.openGroups && hasListedMember(info.phones));
  return { id: key, user, group: { name: info.name, members: listed, recent: groupContext.get(chatJid) ?? [], open } };
}

async function sendReply(chatJid: string, reply: string): Promise<void> {
  for (const [i, part] of bubbles(reply).entries()) {
    if (i) await new Promise((r) => setTimeout(r, 800));
    await sendText(chatJid, part);
  }
}

async function sendArticleOffer(chat:string,jid:string,url:string){
  const offer=createArticleOffer(chat,url);await sendText(jid,offer.text,offer.id);
}

/** What the assistant can do in a chat. `key` is the message to react to; scheduled jobs have none. */
function chatActions(chat: Chat, chatJid: string, key?: WAMessageKey): ChatActions {
  const { user } = chat;
  return {
    react: async (emoji) => {
      if (key?.id) await react(chatJid, key, emoji);
    },
    poll: (question, options, multiple) => sendPoll(chatJid, question, options, multiple),
    sendGoogleLink: async () => {
      if (!chat.group) await sendGoogleLink(user, chatJid);
    },
    pollResults: () => pollResults(chatJid),
    peopleChanged: () => void answerWaiting(),
    send: (text) => sendText(chatJid, text),
    sendTweet: (text,id) => sendText(chatJid,text,id),
    sendVoice: (audio) => sendVoiceNote(chatJid,audio),
    articleVoiceAllowed: async () => {
      const current=getUsers().find(u=>u.id===user.id);if(!current||isGuest(current))return false;
      if(!chat.group)return chat.id===current.id;
      const info=await groupInfo(chatJid,true);return phonesOf(current).some(p=>info.phones.includes(p));
    },
    sendPrivate: (text) => sendText(`${user.phone}@s.whatsapp.net`, text),
    sendImage: (image, caption) => sendImage(chatJid, image, caption),
    sendDocument: (data, filename) => sendDocument(chatJid, data, filename),
    resendMedia: (which) => resendMedia(chatJid, which),
    linkPersonal: () => linkPersonal(user),
    setLocation: (place) => setUserLocation(user.id, place),
    setGroupOpen: (open) => {
      if (chat.group) setGroupOpen(chat.id, open);
    },
    reminders: {
      add: (text, when, repeat, urgent) => addReminder(chatJid, user.name, text, when, repeat, user.timezone, urgent),
      list: () => listReminders(chatJid),
      cancel: (id) => cancelReminder(chatJid, id),
    },
  };
}

/** Messages about their linked WhatsApp go to their private chat with the assistant. */
const notifyPerson = (user: User) => (text: string) => sendText(`${user.phone}@s.whatsapp.net`, text);

async function linkPersonal(user: User): Promise<void> {
  if (personalConnected(user.id)) {
    await notifyPerson(user)("Your WhatsApp is already linked. \"unlink my whatsapp\" removes it.");
    return;
  }
  try {
    startLinking(user);
  } catch (err) {
    await notifyPerson(user)(err instanceof Error ? err.message : "Couldn't start linking. Try again in a minute.");
  }
}

/** Runs a scheduled job (morning brief, dates, watches, travel) in a person's private chat or a group. */
const runJob: RunJob = async (target, prompt) => {
  if (!link.connected || handingOver) { recordIssue(target.kind === "person" ? target.user.id : target.chatId,"scheduled_skipped"); return; }
  const admin = getUsers().find((u) => u.admin) ?? getUsers()[0];
  const chatJid = target.kind === "person" ? `${target.user.phone}@s.whatsapp.net` : target.chatJid;
  const key = target.kind === "person" ? target.user.id : target.chatId;
  // Don't talk over a conversation that's in progress; the job runs again next time.
  if (queues.get(key)?.busy) { recordIssue(key,"scheduled_skipped"); return; }
  const queue = queues.get(key) ?? { busy: false, pending: [] };
  queues.set(key, queue);
  queue.busy = true;
  try {
    const chat = target.kind === "person" ? { id: key, user: target.user } : await groupChat(key, chatJid, admin);
    log.info({ chat: key, job: prompt.slice(0, 40) }, "scheduled job");
    const reply = await respond(chat, [{ text: prompt, images: [], at: new Date() }], chatActions(chat, chatJid));
    if (reply) await sendReply(chatJid, reply);
  } catch (err) {
    recordIssue(key,"scheduled_failed");
    log.error({ chat: key, err }, "scheduled job failed");
  } finally {
    queue.busy = false;
    if (queue.pending.length) void drain(key, queue);
  }
};

/** Commands are handled here, never by the model, so sign-in links and account changes don't go through the model. */
async function runCommand(chat: Chat, chatJid: string, command: string): Promise<string | undefined> {
  const { user, group } = chat;
  if(/^\/(?:zepto|shopping|instamart)(?: basket)?$/.test(command)){
    if(!householdShoppingAccess(user.id,group?chat.id:undefined))return "Household shopping is available only to registered people in the configured household group.";
    return command.endsWith(" basket")?controlHouseholdBasket("household_basket_show",{},user.id,chat.id):householdShopStatus();
  }
  if (/^\/mic flow(?: (current|early|status))?$/.test(command)) {
    if(group||!user.owner)return "Room speech controls are owner-only in private chat.";
    try{return roomSpeech.flowCommand(user.id,(command.split(" ")[2]??"status") as "current"|"early"|"status");}
    catch(error){return error instanceof Error?error.message:"Mic flow unavailable.";}
  }
  if (/^\/mic speech (on|off|status)$/.test(command)) {
    if(group||!user.owner)return "Room speech controls are owner-only in private chat.";
    try{return roomSpeech.command(user.id,command.split(" ").at(-1) as "on"|"off"|"status");}
    catch(error){return error instanceof Error?error.message:"Room speech unavailable.";}
  }
  if (/^\/mic switch (on|off)$/.test(command)) {
    if(group||!user.owner||!getUsers().some(u=>u.id===user.id&&u.owner))return "Physical mic-switch controls are owner-only in private chat.";
    try {return microphoneMuteSwitch(user.id,command.endsWith(" on"));} catch(error) {return error instanceof Error?error.message:"Mic-switch control unavailable.";}
  }
  if (command === "/mic") {
    if (group || isGuest(user) || !getUsers().some(u => u.id === user.id)) return "Microphone controls are available in registered private chats.";
    const url = microphoneLink(user.id);
    return url ? `Open this link, choose a microphone, then hold the circle to speak and release to send. Your reply will appear here and on the page.\n${url}` : "Microphone controls aren't configured or available yet.";
  }
  // Admin commands: "/add Sam +44 7700 900042", "/remove Sam", and in groups "/open" or "/close".
  if (user.admin && group) {
    const open =
      command === "/open" ||
      /\b(speak|talk|reply|respond|chat)\s+(to|with)\s+(every\s?(one|body)|all|any\s?one|everybody)\b/.test(command);
    const close =
      command === "/close" ||
      /\b(only|just)\s+(speak|talk|reply|respond|chat)\b.*\b(list|me|us)\b|\bstop\s+(speaking|talking|replying|responding)\s+to\s+every/.test(command);
    if (open || close) {
      setGroupOpen(chat.id, open && !close);
      return open && !close ? "ok, I'll reply to everyone in here now 👋" : "ok, back to only people on my list in here";
    }
  }
  const admin = user.admin ? /^\/(add|remove)\s+(.+)$/.exec(command) : null;
  if (admin?.[1] === "remove") return removePerson(admin[2], user);
  if (admin?.[1] === "add") {
    const [, name, phone] = /^(.+?)\s+([+\d][\d\s()-]{6,})$/.exec(admin[2]) ?? [];
    if (!name || !phone) return "Send it like: /add Sam +44 7700 900042";
    const result = addPerson(name.replace(/\b\w/g, (c) => c.toUpperCase()), phone, user);
    void answerWaiting();
    return result;
  }

  switch (command) {
    case "/help":
      return commandHelp(user,!!group);
    case "/reset":
      clearHistory(chat.id);
      resetTweetMemory(chat.id);
      return "Fresh start. I still remember the saved notes (/memory shows them).";
    case "/memory": {
      const notes = loadMemory(chat.id);
      return notes.length ? `What I remember:\n${notes.map((n) => `- ${n}`).join("\n")}` : "Nothing saved yet.";
    }
    case "/connect google":
    case "/connect gmail":
    case "/connect calendar":
      if (!googleConfigured()) return "Google isn't set up yet.";
      if (!googleConnectEnabled()) return "Google account linking is disabled. Existing connected accounts still work.";
      if (group) return "Message me privately for that, so your sign-in link stays with you.";
      if (isGuest(user)) return `Google is for people on the list for now: someone who uses ${config.name} can add you. Or run your own ${config.name}, free and open source: ${config.sourceUrl}`;
      await sendGoogleLink(user, chatJid);
      return "";
    case "/link whatsapp":
    case "/link my whatsapp":
      if (group || !user.admin) return group ? "Message me privately for that." : undefined;
      await linkPersonal(user);
      return "";
    case "/unlink whatsapp":
    case "/unlink my whatsapp":
      if (group || !user.admin) return group ? "Message me privately for that." : undefined;
      return (await unlinkPersonal(user.id)) ? "Unlinked, and I've deleted everything I had from your WhatsApp." : "Your WhatsApp isn't linked.";
    case "/people":
      return user.admin && !group ? listPeople() : undefined;
    case "/waitlist":
    case "/waiting list":
      if (!user.admin) return undefined;
      if (group) return "Message me privately for that, so the link stays with you.";
      await sendText(chatJid, adminLink(user));
      return `Approve or decline people there. Works for 30 minutes, ${waitingList().length} waiting right now.`;
    case "/disconnect google":
    case "/disconnect gmail":
    case "/disconnect calendar":
      if (group) return "Message me privately for that.";
      return disconnectMessage(await disconnectGoogle(user.id), user);
    case "/google": {
      const list = googleAccounts(user.id);
      return list.length
        ? `Connected:\n${list.map((a) => `- ${a.email} (${serviceNames(a)})`).join("\n")}\n\n${googleConnectEnabled() ? "/connect google adds another. " : ""}/disconnect google <email> removes one.`
        : googleConnectEnabled() ? "No Google accounts connected. Send /connect google to add one." : "No Google accounts connected. Account linking is disabled.";
    }
  }
  // "/disconnect google someone@example.com" removes just that account.
  const one = /^\/disconnect (?:google|gmail|calendar)\s+(\S+@\S+)$/.exec(command);
  if (one) return group ? "Message me privately for that." : disconnectMessage(await disconnectGoogle(user.id, one[1]), user);
}

function disconnectMessage(removed: string[], user: User): string {
  if (!removed.length) return "That account isn't connected. /google shows what is.";
  const left = googleAccounts(user.id).map((a) => a.email);
  return `Done, removed ${removed.join(", ")} and revoked my access.${left.length ? ` Still connected: ${left.join(", ")}.` : ""}`;
}

/** The sign-in link on its own (so WhatsApp shows it as a card), then a short note underneath. */
async function sendGoogleLink(user: User, chatJid: string): Promise<void> {
  const current = googleAccounts(user.id).map((a) => a.email);
  await sendText(chatJid, googleConnectLink(user, chatJid));
  await sendText(
    chatJid,
    [
      `Works once, for 10 minutes. It lets me read your Gmail and send email only after you say yes, see and add to your Calendar, find and read your Drive, make and add to Docs and Sheets, and manage Google Tasks. Untick anything you'd rather I didn't have.${current.length ? ` Sign in with a different account to add it alongside ${current.join(", ")}.` : ""}`,
      `If Google warns you that the app isn't verified, that's because ${config.name} hasn't been through Google's review. If you're happy to go ahead at your own risk, tap Advanced, then Go to ${config.name}.`,
    ].join("\n\n"),
  );
}

/** Replies to anyone who messaged before being added (via WhatsApp or by editing users.json). */
async function answerWaiting(): Promise<void> {
  if (!link.connected) return;
  for (const { user, chatJid, messages } of takeWaitingFor(getUsers())) {
    log.info({ user: user.id, messages: messages.length }, "answering messages sent before they were added");
    // Nothing recent to answer (they messaged a while ago): a welcome instead, so they know they're in.
    if (!messages.length) {
      await sendText(chatJid, `Hi ${user.name.split(" ")[0]}! You're off the waiting list, so you can use ${config.name} now. Just text me like you'd text a friend, or send /help.`);
      continue;
    }
    for (const m of messages) {
      enqueue({ chatJid, phone: user.phone, senderName: user.name, key: { remoteJid: chatJid, fromMe: false }, at: new Date(m.at), text: m.text, images: [] }, user);
    }
  }
}

startAnalytics();
// Send the last few usage events before stopping (hosts send SIGTERM on restarts and deploys).
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void stopAnalytics().finally(() => process.exit(0)));
setPersonLookup((phone) => (phone ? findUserByPhone(phone) : undefined));
setAudioAccess(async (phone, chat, group) => {
  if (!phone || isDeclined(phone)) return false;
  if (findUserByPhone(phone)) return true;
  return group ? groupIsOpen(chat) : config.guestMessages > 0;
});
setBotPhone(botPhone);
startPersonalWorker(async (userId, text) => {
  const user = getUsers().find((u) => u.id === userId);
  if (user) await notifyPerson(user)(text);
});
startScheduler(runJob);
startMemoryUpkeep();
startMicrophone({
  interrupt:()=>roomSpeech.interrupt(),
  capture:(owner,id,physical)=>roomSpeech.capture(owner,id,physical),
  sealed:(owner,id)=>roomSpeech.sealed(owner,id),
  speechStatus:()=>roomSpeech.status(),
  available: () => link.connected && !handingOver,
  send: async (id, text, messageId) => {
    const current = getUsers().find(u => u.id === id);
    if (!current || !link.connected || handingOver) throw new Error("Microphone delivery unavailable");
    await sendText(`${current.phone}@s.whatsapp.net`, text, messageId);
  },
  converse: async (id, input) => {
    const current = getUsers().find(u => u.id === id);
    if (!current || !link.connected || handingOver) throw new Error("Microphone conversation unavailable");
    const chatJid = `${current.phone}@s.whatsapp.net`;
    onMessage({ source: "microphone", microphone: { doneAt: input.doneAt, transcriptionMs: input.transcriptionMs, warning: input.warning },
      chatJid, phone: current.phone, senderName: current.name, text: input.text, images: [], plainText: false, at: new Date(),
      key: { id: `INKMIC${input.id.replaceAll("-", "")}`, remoteJid: chatJid, fromMe: false } });
  },
});
startLiveTurns({
  available: () => link.connected && !handingOver,
  submit: (id, text) => {
    const current = getUsers().find(u => u.owner);
    if (!current) return false;
    const chatJid = `${current.phone}@s.whatsapp.net`;
    onMessage({ source: "microphone", voiceApp: true, chatJid, phone: current.phone, senderName: current.name, text, images: [], plainText: false,
      at: new Date(), key: { id, remoteJid: chatJid, fromMe: false } });
    return true;
  },
  draft: (text, signal) => {
    const current = getUsers().find(u => u.owner);
    return current ? draftVoiceTurn({ id: current.id, user: current }, text, signal) : undefined;
  },
  record: (text, reply) => {
    const current = getUsers().find(u => u.owner);
    if (!current) return false;
    recordVoiceTurn({ id: current.id, user: current }, text, reply);
    return true;
  },
  warm: said => {
    const current = getUsers().find(u => u.owner);
    if (!current) return false;
    warmVoiceTurn({ id: current.id, user: current }, said);
    return true;
  },
  withdraw: id => {
    for (const q of queues.values()) {
      const i = q.pending.findIndex(p => "msg" in p && p.msg.key.id === id);
      if (i >= 0) { startedPending(q.pending.splice(i, 1).flatMap(p => "msg" in p ? [p.msg] : [])); return true; }
    }
    return false;
  },
});
// Self-changes report to the owner in their private chat.
const owner = getUsers().find((u) => u.owner);
if (owner) startCodingNotifications(owner.id, notifyPerson(owner), () => link.connected);
if (owner) startOperationNotifications(owner.id, notifyPerson(owner), () => link.connected);
if (callingAvailable()) {
  void startOwnerCallBridge({
    available: () => link.connected && !handingOver,
    deliver: async (id, text) => {
      const user = getUsers().find(u => u.id === id && u.owner);
      if (!user || !link.connected || handingOver) throw new Error("Private call verification unavailable");
      await sendText(`${user.phone}@s.whatsapp.net`, text);
    },
    converse: turn => new Promise((resolve, reject) => {
      if (!link.connected || handingOver || turn.signal.aborted) return reject(new Error("Personal call unavailable"));
      const queue = queues.get(turn.owner) ?? { busy: false, pending: [] };
      if (queue.pending.some(item => "phone" in item)) return reject(new Error("A phone turn is already queued"));
      queues.set(turn.owner, queue); queue.pending.push({ phone: turn, resolve, reject, enqueuedAt: Date.now() });
      if (!queue.busy) void drain(turn.owner, queue);
    }),
  }).then(bridge => { ownerCallBridge = bridge; }).catch(() => log.warn("Personal call bridge unavailable"));
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => ownerCallBridge?.close());
  let busy = false;
  setInterval(() => {
    if (busy || !link.connected || handingOver) return;
    const current = getUsers().find(u => u.owner); if (!current) return;
    busy = true;
    void (async () => {
      const reply = await requestCall({ action: "events", actor: current.id });
      for (const event of reply.events ?? []) {
        const live = getUsers().find(u => u.id === current.id && u.owner); if (!live) return;
        await sendText(`${live.phone}@s.whatsapp.net`, event.text, `CALL${event.id.toUpperCase()}`);
        await requestCall({ action: "ack", actor: live.id, id: event.id });
      }
    })().catch(() => log.warn("Calling notifications delayed")).finally(() => { busy = false; });
  }, 15000).unref();
}
startCommandAnnouncements(() => link.connected && !handingOver, sendText);
startReliabilityRetention();
startMailReview({
  available: id => link.connected && !handingOver && !queues.get(id)?.busy && !queues.get(id)?.pending.length,
  exclusive: async (id, work) => {
    if (!link.connected || handingOver || !mailReviewEnabled(id)) return false;
    const queue = queues.get(id) ?? { busy: false, pending: [] };
    if (queue.busy || queue.pending.length) return false;
    // Incoming human messages wait until the complete preview is registered, not just transmitted.
    queue.busy = true; queues.set(id, queue);
    try { await work(); return true; }
    finally { queue.busy = false; if (queue.pending.length) void drain(id, queue); else queues.delete(id); }
  },
  send: async (id, text, messageId) => {
    const current = getUsers().find(u => u.id === id && u.owner);
    if (!current || !mailReviewEnabled(id) || !link.connected || handingOver) throw new Error("Mail alert delivery paused");
    await sendText(`${current.phone}@s.whatsapp.net`, text, messageId);
  },
});
startTweetEditor({
  available: () => {
    const id=process.env.INKLING_TWEETS_USER_ID;
    return !!id && tweetsEnabled(id) && link.connected && !handingOver && ![...queues.values()].some(q=>q.busy || q.pending.length);
  },
  sendToOwner: async (id,text,messageId) => {
    const current=getUsers().find(u=>u.id===id&&u.owner);
    if(!current || !tweetsEnabled(id) || !link.connected || handingOver) throw new Error("Tweet delivery paused");
    await sendText(`${current.phone}@s.whatsapp.net`,text,messageId);
  },
});
startReadingNotifications({
  connected: () => link.connected && !handingOver,
  permitted: async (group, by) => {
    if (queues.get(group)?.busy) return false;
    const authorizer = getUsers().find(u => u.id === by && u.owner);
    if (!authorizer) return false;
    const info = await groupInfo(`${group.slice("group-".length)}@g.us`, true);
    return phonesOf(authorizer).some(phone => info.phones.includes(phone)) && !queues.get(group)?.busy;
  },
  send: (group, text, id) => sendText(`${group.slice("group-".length)}@g.us`, text, id),
});
if (owner) startChanges((text) => notifyPerson(owner)(text), owner.id, () => link.connected);
startReminders(
  async (chatJid, text, urgent) => {
    if (!link.connected) throw new Error("WhatsApp isn't connected yet");
    // Urgent ones also arrive as a voice note, which is harder to miss than a text. If speech fails, the text still goes.
    if (urgent) {
      await speak(text.replace(/^⏰\s*/, "Reminder: "))
        .then((audio) => sendVoiceNote(chatJid, audio))
        .catch((err) => log.warn({ err }, "couldn't send a voice reminder"));
    }
    await sendText(chatJid, text);
  },
  (chatJid) => chatJid.endsWith("@g.us"),
);
setInterval(() => void answerWaiting().catch((err) => log.error({ err }, "couldn't answer waiting messages")), 30_000);

const encrypted = encryptStoredChats();
if (encrypted) log.info({ files: encrypted }, "encrypted stored chats");

const users = getUsers();
log.info({ users: users.map((u) => u.id), model: config.model, voice: config.transcribeModel }, "starting inkling");
startWeb();

// If an older copy is still running (a deploy), it finishes its replies and hands WhatsApp over first.
await waitForHandover();

// Text the owner once per start (not on every reconnect), so a finished deploy announces itself.
let announced = false;
let replayed = false;
await startWhatsApp(onMessage, () => {
  keepAlive(handOver);
  // Once per start, answer what was left from before: messages the last copy received but didn't start. (Ones
  // sent while no copy was connected arrive from WhatsApp itself, see whatsapp.ts.)
  if (!replayed) {
    replayed = true;
    setTimeout(() => takePending().forEach(onMessage), 3000);
  }
  const owner = config.announceTo && getUsers().find((u) => u.id === config.announceTo);
  if (announced || !owner) return;
  announced = true;
  const when = new Date().toLocaleTimeString("en-GB", { timeZone: owner.timezone, timeStyle: "short" });
  sendText(`${owner.phone}@s.whatsapp.net`, `I'm back up (${when}), running ${config.model}.`).catch((err) =>
    log.warn({ err }, "couldn't send the startup message"),
  );
});

// This custom WhatsApp client does not mount Swiggy's payment widget: poll only its own approved UPI checkout.
let shoppingPolling=false;
if(instamartEnabled()){
 const timer=setInterval(()=>{if(shoppingPolling||!link.connected||handingOver)return;shoppingPolling=true;
  void householdCheckout.poll().then(async updates=>{
   for(const update of updates){
    if(update.group!==config.zeptoGroupId)continue;
    await sendText(`${update.group.slice("group-".length)}@g.us`,update.text,`INKSHOP${update.id}${Date.now()}`);
   }
  }).catch(()=>log.warn("household payment status unavailable")).finally(()=>{shoppingPolling=false;});
 },10000);timer.unref();
}
