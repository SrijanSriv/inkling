import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { attachLocalCall } from '../../src/calling-media.ts';
import { pcmToMulaw } from '../../src/calling-audio.ts';

// All sockets terminate on loopback. Speech/model functions are in-memory fakes.
const accountSid = 'AC' + 'a'.repeat(32), callSid = 'CA' + 'b'.repeat(32), streamSid = 'MZ' + 'c'.repeat(32);
const nonce = 'd'.repeat(32);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > end) throw new Error('Synthetic telephone check timed out'); await sleep(10); }
}
function pcm(seconds = 0.04) {
  const audio = Buffer.alloc(Math.round(24000 * seconds) * 2);
  for (let i = 0; i < audio.length / 2; i++) audio.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * 350 / 24000) * 6000), i * 2);
  return audio;
}
async function fixture(overrides = {}) {
  const messages = [], summaries = [], prompts = [], keypad = [], syntheses = [], transcriptions = [];
  let closed = 0, connected = 0, paused = 0, interrupted = 0, sequence = 0, chunk = 0, timestamp = 0;
  let automaticMarks = overrides.automaticMarks ?? true;
  const attempt = { id: 'C1-synthetic', job: 'C1', owner: 'synthetic', nonce, to: '+12025550102', goal: 'Synthetic local transport',
    opening: 'Hello.', kind: 'task', speech: 'local', maxSeconds: 60, startedAt: Date.now(), reserved: 1,
    progress: { state: 'bound', sid: callSid, status: 'in-progress' }, cancelRequested: false, lastSequence: -1, ...overrides.attempt };
  const dialogue = {
    acceptsSpeech: () => true,
    prompt: async (text, warning) => { prompts.push({ text, warning }); return { say: 'The synthetic reply.', end: false, notes: '' }; },
    digit: async digit => { keypad.push(digit); }, pause: () => { paused++; }, interrupt: () => { interrupted++; },
    close: () => { closed++; return 'Synthetic notes.'; }, ...overrides.dialogue,
  };
  const server = createServer(), wss = new WebSocketServer({ server, maxPayload: 16000, perMessageDeflate: false });
  wss.on('connection', ws => attachLocalCall(ws, {
    attempt, accountSid, connect: (sid, stream) => { assert.equal(sid, callSid); assert.equal(stream, streamSid); connected++; },
    dialogue: () => dialogue, active: () => true, finished: summary => summaries.push(summary),
    transcribe: async (wav, signal) => { transcriptions.push(Buffer.from(wav)); signal.throwIfAborted(); return { text: 'Synthetic utterance.' }; },
    synthesize: async function* (text, signal) { syntheses.push(text); signal.throwIfAborted(); yield pcm(); },
    ...overrides.options,
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  const send = event => client.send(JSON.stringify({ sequenceNumber: String(++sequence), streamSid, ...event }));
  client.on('message', raw => {
    const message = JSON.parse(raw.toString()); messages.push(message);
    if (message.event === 'mark' && automaticMarks) send({ event: 'mark', mark: message.mark });
  });
  await once(client, 'open');
  return {
    client, messages, summaries, prompts, keypad, syntheses, transcriptions,
    counts: () => ({ closed, connected, paused, interrupted }),
    send,
    connect: () => client.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' })),
    start: (changes = {}) => send({ event: 'start', start: { accountSid, callSid, streamSid, tracks: ['inbound'],
      mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 }, customParameters: { attempt: nonce }, ...changes } }),
    media: audio => { send({ event: 'media', media: { track: 'inbound', chunk: String(++chunk), timestamp: String(timestamp), payload: audio.toString('base64') } }); timestamp += audio.length / 8; },
    ack: mark => send({ event: 'mark', mark: { name: mark } }),
    automaticMarks: enabled => { automaticMarks = enabled; },
    async close() {
      client.terminate(); await waitFor(() => summaries.length > 0);
      for (const wav of transcriptions) wav.fill(0);
      await new Promise(resolve => wss.close(resolve)); await new Promise(resolve => server.close(resolve));
    },
  };
}
const checks = [];
async function check(name, run) { await run(); checks.push(name); console.log(`PASS ${name}`); }

await check('speech before private unlock cannot cancel the greeting or trigger transcription', async () => {
  const f = await fixture({ dialogue: { acceptsSpeech: () => false }, options: {
    synthesize: async function* () { await sleep(100); yield pcm(0.2); },
  } });
  try {
    f.connect(); f.start(); f.media(Buffer.alloc(160 * 15, 0x80).subarray(0,1600));
    await waitFor(() => f.messages.some(m => m.event === 'mark'));
    assert.equal(f.counts().interrupted, 0); assert.equal(f.counts().paused, 0);
    assert.equal(f.transcriptions.length, 0); assert(f.messages.some(m => m.event === 'media'));
  } finally { await f.close(); }
});

await check('spoken messages ignore incoming speech and end only after acknowledged playback', async () => {
  const f = await fixture({ attempt: { kind: 'announcement' }, automaticMarks: false, dialogue: { acceptsSpeech: () => false } });
  try {
    f.connect(); f.start(); await waitFor(() => f.messages.some(m => m.event === 'mark'));
    assert.equal(f.summaries.length, 0);
    f.media(Buffer.alloc(1600, 0x80));
    f.send({ event: 'dtmf', dtmf: { track: 'inbound', digit: '7' } });
    f.ack(f.messages.find(m => m.event === 'mark').mark.name);
    await waitFor(() => f.summaries.length);
    assert.match(f.summaries[0], /acknowledged playback/);
    assert.match(f.summaries[0], /320 bytes sent; 1 playback segments acknowledged; 0 speech interruptions/);
    assert.equal(f.prompts.length, 0); assert.equal(f.transcriptions.length, 0);
    assert.equal(f.keypad.length, 0);
  } finally { await f.close(); }
});

await check('documented start binds exact call and streams raw paced mu-law', async () => {
  const f = await fixture();
  try {
    f.connect(); f.start(); await waitFor(() => f.messages.some(m => m.event === 'mark'));
    assert.equal(f.counts().connected, 1); assert.deepEqual(f.syntheses, ['Hello.']);
    const audio = f.messages.filter(m => m.event === 'media').map(m => Buffer.from(m.media.payload, 'base64'));
    assert.equal(audio.length, 2); assert.equal(Buffer.concat(audio).length, 320);
    assert(audio.every(frame => frame.length <= 160)); assert.notEqual(Buffer.concat(audio).subarray(0, 4).toString(), 'RIFF');
    f.send({ event: 'dtmf', dtmf: { track: 'inbound', digit: '7' } });
    await waitFor(() => f.keypad.length === 1); assert.deepEqual(f.keypad, ['7']);
    assert.equal(f.prompts.length, 0); assert.equal(f.transcriptions.length, 0);
    f.send({ event: 'stop', stop: { accountSid, callSid } }); await waitFor(() => f.summaries.length);
    assert.equal(f.summaries.length, 1); assert.equal(f.counts().closed, 1);
  } finally { await f.close(); }
});

await check('media, start, identity and protocol replays fail closed', async () => {
  const mutations = [
    f => f.start(),
    f => { f.connect(); f.start({ accountSid: 'AC' + 'e'.repeat(32) }); },
    f => { f.connect(); f.start({ callSid: 'CA' + 'e'.repeat(32) }); },
    f => { f.connect(); f.start({ customParameters: { attempt: 'wrong' } }); },
    f => { f.connect(); f.start({ tracks: ['outbound'] }); },
    f => { f.connect(); f.start({ mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 16000, channels: 1 } }); },
    f => { f.connect(); f.start(); f.start(); },
    f => { f.connect(); f.start(); f.send({ event: 'media', streamSid: 'MZ' + 'f'.repeat(32), media: { track: 'inbound', chunk: '1', timestamp: '0', payload: '/w==' } }); },
    f => { f.connect(); f.start(); f.send({ event: 'media', media: { track: 'inbound', chunk: '1', timestamp: '0', payload: '////=' } }); },
    f => { f.connect(); f.start(); f.send({ event: 'media', sequenceNumber: '1', media: { track: 'inbound', chunk: '1', timestamp: '0', payload: '/w==' } }); },
    f => { f.connect(); f.start(); f.send({ event: 'stop', stop: { accountSid, callSid: 'CA' + 'e'.repeat(32) } }); },
    f => { f.connect(); f.start(); f.client.send(Buffer.from('binary')); },
  ];
  for (const mutate of mutations) {
    const f = await fixture();
    try { mutate(f); await waitFor(() => f.summaries.length); assert.equal(f.summaries.length, 1); assert.equal(f.prompts.length, 0); }
    finally { await f.close(); }
  }
});

await check('cleared old marks cannot acknowledge a new generation', async () => {
  const f = await fixture({ automaticMarks: false, options: { synthesize: async function* () { yield pcm(0.2); } },
    dialogue: { digit: async () => ({ say: 'A new reply.', end: true, notes: '' }) } });
  try {
    f.connect(); f.start(); await waitFor(() => f.messages.some(m => m.event === 'mark'));
    const old = f.messages.find(m => m.event === 'mark').mark.name;
    f.send({ event: 'dtmf', dtmf: { track: 'inbound', digit: '3' } });
    await waitFor(() => f.messages.some(m => m.event === 'clear'));
    await waitFor(() => f.messages.filter(m => m.event === 'mark').length === 2);
    const current = f.messages.filter(m => m.event === 'mark')[1].mark.name;
    f.ack(old); await sleep(60); assert.equal(f.summaries.length, 0);
    f.ack(current); await waitFor(() => f.summaries.length); assert.equal(f.summaries.length, 1);
    assert.equal(f.counts().interrupted, 1);
  } finally { await f.close(); }
});

await check('speech onset clears playback and late synthesis never reaches the socket', async () => {
  let resume, aborted = false;
  const f = await fixture({ options: { synthesize: async function* (_text, signal) {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    yield pcm(0.2); await new Promise(resolve => { resume = resolve; }); yield pcm(0.04);
  } } });
  const voice = await pcmToMulaw(pcm(0.16), new AbortController().signal);
  try {
    f.connect(); f.start(); await waitFor(() => typeof resume === 'function');
    for (let at = 0; at < voice.length; at += 160) f.media(voice.subarray(at, at + 160));
    await waitFor(() => f.messages.some(m => m.event === 'clear')); assert(aborted);
    const before = f.messages.filter(m => m.event === 'media').length;
    resume(); await sleep(80); assert.equal(f.messages.filter(m => m.event === 'media').length, before);
    assert.equal(f.prompts.length, 0); assert.equal(f.counts().interrupted, 1);
  } finally { voice.fill(0); resume?.(); await f.close(); }
});

await check('complete caller utterance alone crosses the local transcription boundary', async () => {
  const f = await fixture(), voice = await pcmToMulaw(pcm(0.4), new AbortController().signal);
  try {
    f.connect(); f.start(); await waitFor(() => f.messages.some(m => m.event === 'mark'));
    const incoming = Buffer.concat([voice, Buffer.alloc(5600, 255)]);
    for (let at = 0; at < incoming.length; at += 160) f.media(incoming.subarray(at, at + 160));
    incoming.fill(0); await waitFor(() => f.prompts.length === 1);
    assert.equal(f.transcriptions.length, 1); assert.equal(f.transcriptions[0].readUInt32LE(24), 16000);
    assert.deepEqual(f.prompts, [{ text: 'Synthetic utterance.', warning: undefined }]);
  } finally { voice.fill(0); await f.close(); }
});

await check('a slow obsolete recognizer settles before the single queued utterance starts', async () => {
  let finishFirst, transcribing = 0;
  const f = await fixture({ options: { transcribe: async () => {
    if (++transcribing === 1) return new Promise(resolve => { finishFirst = resolve; });
    return { text: 'Only the new utterance.' };
  } } });
  const voice = await pcmToMulaw(pcm(0.4), new AbortController().signal);
  const incoming = Buffer.concat([voice, Buffer.alloc(5600, 255)]);
  const utterance = () => { for (let at = 0; at < incoming.length; at += 160) f.media(incoming.subarray(at, at + 160)); };
  try {
    f.connect(); f.start(); await waitFor(() => f.messages.some(m => m.event === 'mark'));
    utterance(); await waitFor(() => typeof finishFirst === 'function');
    await sleep(250); utterance(); await sleep(50);
    assert.equal(transcribing, 1); assert.equal(f.prompts.length, 0);
    finishFirst({ text: 'This stale text must not reach dialogue.' });
    await waitFor(() => f.prompts.length === 1);
    assert.equal(transcribing, 2); assert.equal(f.prompts[0].text, 'Only the new utterance.');
  } finally { finishFirst?.({ text: 'stale' }); voice.fill(0); incoming.fill(0); await f.close(); }
});

await check('playback pipelines a bounded 600 ms window across delayed acknowledgements', async () => {
  const f = await fixture({ automaticMarks: false, options: { synthesize: async function* () { yield pcm(1); } } });
  try {
    f.connect(); f.start(); await waitFor(() => f.messages.filter(m => m.event === 'mark').length === 3);
    assert.equal(f.messages.filter(m => m.event === 'media').length, 30);
    const initial = f.messages.filter(m => m.event === 'mark');
    f.ack(initial[0].mark.name); f.ack(initial[1].mark.name); f.ack(initial[2].mark.name);
    f.automaticMarks(true); await waitFor(() => f.messages.filter(m => m.event === 'mark').length === 5);
    assert.equal(f.summaries.length, 0);
  } finally { await f.close(); }
});

await check('unacknowledged playback expires without exceeding its bounded audio window', async () => {
  const f = await fixture({ automaticMarks: false, options: { synthesize: async function* () { yield pcm(1); } } });
  try {
    f.connect(); f.start(); await waitFor(() => f.summaries.length, 4000);
    assert.equal(f.messages.filter(m => m.event === 'mark').length, 3);
    assert.equal(f.messages.filter(m => m.event === 'media').length, 30);
    assert.equal(f.summaries.length, 1);
  } finally { await f.close(); }
});

console.log(`${checks.length} local media checks passed. No provider, account, microphone or room playback was used.`);
