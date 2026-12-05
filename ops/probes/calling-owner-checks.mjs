import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ellie-owner-call-'));
const original = process.cwd(); process.chdir(scratch);
Object.assign(process.env, { INKLING_DATA_DIR: scratch, INKLING_SECRET_KEY: Buffer.alloc(32, 9).toString('base64'),
  INKLING_AI_PROVIDER: 'compatible', INKLING_CALLING_ENABLED: 'true', INKLING_CALLING_SOCKET: path.join(scratch, 'call.sock'),
  INKLING_MIC_COMPACT: 'true' });
const user = { id: 'owner', name: 'Example', phone: '12025550101', otherPhones: [], admin: true, owner: true, timezone: 'UTC' };
fs.writeFileSync(path.join(scratch, 'users.json'), JSON.stringify({ users: [user] }));
const load = name => import(pathToFileURL(path.join(root, 'src', name)).href);
const { startOwnerCallBridge, ownerCallRequest } = await load('calling-owner.ts');
const { callSpeechChoice } = await load('calling-client.ts');
const { Calling } = await load('calling.ts');
const { callingSettings } = await load('calling-types.ts');
const { phoneToolAllowed } = await load('calling-policy.ts');
const { saveMemory, loadHistory } = await load('store.ts');
const checks = [];
const check = async (name, run) => { await run(); checks.push(name); console.log(`PASS ${name}`); };
const who = (nonce = 'a'.repeat(32), session = 'session') => ({ actor: user.id, nonce, session });
let clock = Date.now(), active = true, delivered = [], turns = [], verificationGate;
let implementation = async input => { turns.push(input.text); return 'A private answer.'; };
const bridge = await startOwnerCallBridge({ available: () => active, now: () => clock,
  verify: async (actor, nonce, session) => {
    await verificationGate?.();
    return actor === user.id && active && session === 'session' ? { id: 'C1' } : undefined;
  },
  deliver: async (owner, text) => { assert.equal(owner, user.id); delivered.push(text); },
  converse: input => implementation(input),
});
const request = command => ownerCallRequest({ ...who(), ...command });
let modelServer, modelHandler;
const modelResult = (res, output) => {
  const response = { id: 'resp_phone', object: 'response', created_at: 1, status: 'completed', output, usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 } };
  res.setHeader('content-type', 'text/event-stream');
  res.write('event: response.created\ndata: ' + JSON.stringify({ type: 'response.created', response: { ...response, status: 'in_progress', output: [] }, sequence_number: 0 }) + '\n\n');
  res.end('event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response, sequence_number: 1 }) + '\n\n');
};
const syntheticActions = () => {
  const unused = async () => { throw new Error('Unexpected output action'); };
  return { react: async () => {}, poll: unused, sendGoogleLink: unused, pollResults: () => '', peopleChanged: async () => {}, setGroupOpen: () => {},
    send: unused, sendPrivate: unused, sendImage: unused, sendDocument: unused, resendMedia: unused,
    linkPersonal: unused, setLocation: unused, reminders: { add: () => 'Saved.', list: () => '', cancel: () => '' } };
};
const reminderOutput = [{ type: 'function_call', id: 'fc_reminder', call_id: 'reminder', name: 'set_reminder',
  arguments: JSON.stringify({ text: 'Synthetic task', when: '2026-12-05T10:00', repeat: 'none', urgent: false }) }];
try {
  await check('personal context stays locked until fresh call-bound keypad verification', async () => {
    assert.equal((await request({ action: 'turn', id: '1'.repeat(32), text: 'Read my notes' })).state, 'rejected');
    assert.equal((await request({ action: 'open' })).state, 'pending');
    assert.equal(delivered.length, 1);
    assert.equal((await request({ action: 'open' })).state, 'pending'); assert.equal(delivered.length, 1);
    assert.equal((await request({ action: 'turn', id: '1'.repeat(32), text: 'Read my notes' })).state, 'pending');
    assert.deepEqual(turns, []);
    const code = delivered[0].match(/code: (\d{8})/)[1];
    for (const digit of code) assert.equal((await request({ action: 'digit', digit })).state, 'pending');
    assert.equal((await request({ action: 'digit', digit: '#' })).state, 'unlocked');
    assert.equal((await request({ action: 'turn', id: '1'.repeat(32), text: 'Read my notes' })).state, 'reply');
    assert.deepEqual(turns, ['Read my notes']);
    assert.equal((await request({ action: 'turn', session: 'wrong', id: '2'.repeat(32), text: 'Leaked?' })).state, 'rejected');
  });
  await check('duplicate utterances never run a personal tool twice', async () => {
    assert.equal((await request({ action: 'turn', id: '1'.repeat(32), text: 'Read my notes' })).state, 'reply');
    assert.equal((await request({ action: 'turn', id: '1'.repeat(32), text: 'Different instruction' })).state, 'rejected');
    assert.equal(turns.length, 1);
  });
  await check('expired challenges and three wrong entries cannot unlock', async () => {
    await request({ action: 'close' }); delivered = [];
    await request({ action: 'open' }); const correct = delivered[0].match(/code: (\d{8})/)[1];
    const wrong = correct === '00000000' ? '11111111' : '00000000';
    for (let attempt = 0; attempt < 3; attempt++) {
      for (const digit of wrong) await request({ action: 'digit', digit });
      assert.equal((await request({ action: 'digit', digit: '#' })).state, attempt === 2 ? 'rejected' : 'pending');
    }
    assert.equal((await request({ action: 'turn', id: '2'.repeat(32), text: 'Secret?' })).state, 'rejected');
    await request({ action: 'close' }); await request({ action: 'open' }); clock += 91000;
    assert.equal((await request({ action: 'digit', digit: '1' })).state, 'rejected');
    assert.equal(turns.length, 1);
  });
  await check('lost or revoked call sessions cancel in-flight personal work', async () => {
    clock = Date.now(); await request({ action: 'close' }); delivered = [];
    await request({ action: 'open' });
    for (const digit of delivered[0].match(/code: (\d{8})/)[1] + '#') await request({ action: 'digit', digit });
    let entered; const started = new Promise(resolve => { entered = resolve; });
    let cancelObserved = false;
    implementation = async input => { entered(); await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true })); cancelObserved = true; throw new Error('Cancelled'); };
    const abort = new AbortController();
    const pending = ownerCallRequest({ action: 'turn', ...who(), id: '3'.repeat(32), text: 'A slow request' }, abort.signal);
    const rejected = assert.rejects(pending); await started; abort.abort(); await rejected;
    await new Promise(resolve => setTimeout(resolve, 20)); assert(cancelObserved);
    active = false;
    assert.equal((await request({ action: 'turn', id: '4'.repeat(32), text: 'No longer active' })).state, 'rejected'); active = true;
  });
  await check('bridge validation rechecks cancellation after its asynchronous session lookup', async () => {
    await request({ action: 'close' }); delivered = [];
    await request({ action: 'open' });
    for (const digit of delivered[0].match(/code: (\d{8})/)[1] + '#') await request({ action: 'digit', digit });
    let entered, release, report;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const checked = new Promise(resolve => { report = resolve; });
    implementation = async input => {
      verificationGate = () => gate;
      const cancelled = new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
      const valid = input.valid(); entered();
      await cancelled; release();
      report({ aborted: input.signal.aborted, valid: await valid });
      return 'A stale response that must not be delivered.';
    };
    const abort = new AbortController();
    const pending = ownerCallRequest({ action: 'turn', ...who(), id: '5'.repeat(32), text: 'Check cancellation during verification' }, abort.signal);
    const rejected = assert.rejects(pending);
    try {
      await started; abort.abort(); await rejected;
      assert.deepEqual(await checked, { aborted: true, valid: false });
    } finally { release(); verificationGate = undefined; await request({ action: 'close' }); }
  });
  await check('per-call speech choice is explicit and local mode cannot silently fall back', async () => {
    assert.equal(callSpeechChoice('call me using local speech'), 'local');
    assert.equal(callSpeechChoice('call the office with Twilio speech'), 'cloud');
    assert.equal(callSpeechChoice('call me'), undefined); assert.equal(callSpeechChoice('local or cloud?'), undefined);
    assert.equal(callSpeechChoice('call my local dentist'), undefined);
    assert.equal(callSpeechChoice('call Twilio support'), undefined);
    assert.equal(callSpeechChoice('[Friday at noon] local'), 'local');
    for (const [words, speech] of [
      ['call me with local speech', 'local'], ['use cloud for this call', 'cloud'], ['call me via Kokoro', 'local'],
      ['call me using Twilio', 'cloud'], ['[Friday at noon] cloud please', 'cloud'], ['call the local office using cloud speech', 'cloud'],
      ['call me with local or cloud speech', undefined], ['call the cloud support team', undefined],
    ]) assert.equal(callSpeechChoice(words), speech, words);
    const settings = callingSettings.parse({ accountSid: 'AC' + 'a'.repeat(32), authToken: 'b'.repeat(32), from: '+12025550100',
      publicUrl: 'https://calls.example.com', socket: path.join(scratch, 'other.sock'), maxSeconds: 180,
      ratePerMinute: .2, relayRatePerMinute: .07, perCallBudget: 1, dailyBudget: 2, countryPrefixes: ['1'] });
    const provider = { create: async () => { throw new Error('Must not dial'); }, stop: async () => {}, lookup: async () => { throw new Error(); } };
    const calls = new Calling(settings, path.join(scratch, 'other.sealed'), provider, () => user);
    await assert.rejects(calls.handle({ action: 'prepare', actor: user.id, requestId: 'missing-mode', plan: { kind: 'personal', goal: 'Talk with Ellie', maxSeconds: 120 } }));
    await assert.rejects(calls.handle({ action: 'prepare', actor: user.id, requestId: 'local', plan: { kind: 'personal', speech: 'local', goal: 'Talk with Ellie', maxSeconds: 120 } }), /not configured/);
    const p = await calls.handle({ action: 'prepare', actor: user.id, requestId: 'cloud', plan: { kind: 'personal', speech: 'cloud', goal: 'Talk with Ellie', maxSeconds: 120 } });
    assert.match(p.text, /Cloud speech/); assert.match(p.text, /keypad/); assert.match(p.text, new RegExp(user.phone));
  });
  await check('phone origin uses normal owner context but cannot offer typed-only capabilities', async () => {
    const requests = [];
    modelServer = createServer(async (req, res) => {
      const buffers = []; for await (const part of req) buffers.push(part);
      const body = JSON.parse(Buffer.concat(buffers).toString()); requests.push(body);
      if (modelHandler) return modelHandler(body, res);
      const output = requests.length === 2
        ? [{ type: 'function_call', id: 'fc_denied', call_id: 'denied', name: 'confirm_send', arguments: '{}' }]
        : [{ id: 'msg_phone', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: requests.length === 1 ? '<VOICE_TOOLS>' : 'Your synthetic preference is green.', annotations: [] }] }];
      modelResult(res, output);
    });
    await new Promise(resolve => modelServer.listen(0, '127.0.0.1', resolve));
    process.env.INKLING_AI_BASE_URL = `http://127.0.0.1:${modelServer.address().port}/v1`;
    saveMemory(user.id, ['Synthetic personal preference: green.']);
    const { respond } = await load('agent.ts');
    const sent = [], unused = async () => { throw new Error('Unexpected output action'); };
    const actions = { react: async () => {}, poll: unused, sendGoogleLink: unused, pollResults: () => '', peopleChanged: async () => {}, setGroupOpen: () => {},
      send: async text => { sent.push(text); }, sendPrivate: async text => { sent.push(text); }, sendImage: unused, sendDocument: unused, resendMedia: unused,
      linkPersonal: unused, setLocation: unused, reminders: { add: () => 'Saved.', list: () => '', cancel: () => '' } };
    const input = [{ source: 'phone', text: 'What is my preference?', images: [], at: new Date(), requestId: 'PHONEfixture' }];
    await assert.rejects(respond({ id: user.id, user }, input, actions), /authenticated/);
    const reply = await respond({ id: user.id, user }, input, actions, undefined, { signal: new AbortController().signal, valid: async () => true });
    assert.match(reply, /green/); assert(requests.length);
    assert.match(requests[0].instructions, /Synthetic personal preference: green/);
    assert.match(requests[0].instructions, /authenticated personal telephone/);
    assert(requests.some(request => request.tools?.some(tool => tool.type === 'function')), 'The test must exercise expanded tools');
    for (const request of requests) {
      assert.match(request.instructions, /authenticated personal telephone/);
      assert.doesNotMatch(request.instructions, /manually activated room microphone/);
      for (const tool of request.tools ?? []) if (tool.type === 'function') assert(phoneToolAllowed(tool.name), tool.name);
    }
    for (const name of ['confirm_send', 'send_email', 'send_as_me', 'calendar_invite', 'prepare_phone_call', 'prepare_personal_call', 'set_admin', 'household_checkout_preview']) assert(!phoneToolAllowed(name));
    assert(loadHistory(user.id).some(turn => turn.role === 'assistant' && turn.content.includes('audio delivery was not verified')));
    assert.deepEqual(sent, []);
    assert(requests.some(request => request.input.some(item => item.type === 'function_call_output' && String(item.output).includes('not available'))));
    const { drafts } = await load('drafts.ts');
    drafts.set(user.id, { kind: 'email', to: 'reader@example.com', name: 'Reader', text: 'Synthetic draft.', createdAt: Date.now() });
    const spokenYes = await respond({ id: user.id, user }, [{ ...input[0], text: 'yes' }], actions, undefined, { signal: new AbortController().signal, valid: async () => true });
    assert.match(spokenYes, /type your approval/); assert(drafts.has(user.id)); drafts.delete(user.id);
  });
  await check('cancellation during asynchronous action validation cannot start a phone tool', async () => {
    const { respond } = await load('agent.ts');
    const abort = new AbortController(), actions = syntheticActions();
    let modelReturned = false, added = 0;
    actions.reminders.add = () => { added++; return 'Saved synthetic reminder R-proof.'; };
    modelHandler = (body, res) => {
      assert(body.tools.some(tool => tool.name === 'set_reminder'));
      modelReturned = true; modelResult(res, reminderOutput);
    };
    try {
      const reply = await respond({ id: user.id, user }, [{ source: 'phone', text: 'Remind me about the synthetic task tomorrow at ten.',
        images: [], at: new Date(), requestId: 'PHONEcancel-before-tool' }], actions, undefined, {
        signal: abort.signal, valid: async () => {
          if (modelReturned) { await new Promise(resolve => setTimeout(resolve, 0)); abort.abort(); }
          return true;
        },
      });
      assert(modelReturned); assert(abort.signal.aborted); assert.equal(added, 0); assert.equal(reply, '');
    } finally { modelHandler = undefined; }
  });
  await check('completed phone tool receipts survive interruption of the next model stream', async () => {
    const { respond } = await load('agent.ts');
    const abort = new AbortController(), actions = syntheticActions(), before = loadHistory(user.id).length;
    let requests = 0, added = 0;
    actions.reminders.add = () => { added++; return 'Saved synthetic reminder R-proof.'; };
    modelHandler = (body, res) => {
      if (++requests === 1) {
        assert(body.tools.some(tool => tool.name === 'set_reminder'));
        modelResult(res, reminderOutput);
      } else { assert.equal(added, 1); abort.abort(); }
    };
    try {
      const reply = await respond({ id: user.id, user }, [{ source: 'phone', text: 'Remind me about the synthetic task tomorrow at ten.',
        images: [], at: new Date(), requestId: 'PHONEcancel-after-tool' }], actions, undefined, { signal: abort.signal, valid: async () => true });
      assert.equal(requests, 2); assert.equal(added, 1); assert.equal(reply, '');
      const history = loadHistory(user.id).slice(before);
      assert.equal(history.length, 2); assert(history[0].sourceIds.includes('PHONEcancel-after-tool'));
      assert.match(history[1].content, /Phone turn interrupted; audio delivery was not verified/);
      assert.match(history[1].content, /set_reminder: Saved synthetic reminder R-proof\./);
    } finally { modelHandler = undefined; }
  });
  console.log(`${checks.length} owner-call checks passed. Only synthetic identities, private sockets and a local fake model were used.`);
} finally {
  bridge.close(); if (modelServer) { modelServer.closeAllConnections(); await new Promise(resolve => modelServer.close(resolve)); }
  process.chdir(original); fs.rmSync(scratch, { recursive: true, force: true });
}
