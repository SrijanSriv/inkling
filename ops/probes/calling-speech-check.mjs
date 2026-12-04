import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { attachLocalCall } from '../../src/calling-media.ts';
import { synthesizeCall } from '../../src/calling-speech.ts';

if (!process.argv.includes('--local-services')) throw new Error('Use --local-services to test the configured speech gateway. No phone call or room playback is used.');
const accountSid = 'AC' + 'a'.repeat(32), sid = 'CA' + 'b'.repeat(32), streamSid = 'MZ' + 'c'.repeat(32), nonce = 'd'.repeat(32);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let frames = 0, audibleBytes = 0, marks = 0, interrupted = 0, sequence = 0, chunk = 0, timestamp = 0, synthesized = false;
const server = createServer(), wss = new WebSocketServer({ server });
wss.on('connection', ws => attachLocalCall(ws, { accountSid,
  attempt: { id: 'synthetic', job: 'C1', owner: 'synthetic', nonce, to: '+12025550101', goal: 'Synthetic greeting only',
    opening: 'Hi, this is your AI assistant. Open WhatsApp for your call code. Enter its eight digits here, then press hash.',
    kind: 'personal', speech: 'local', maxSeconds: 120, startedAt: Date.now(), reserved: 0,
    progress: { state: 'bound', sid, status: 'in-progress' }, cancelRequested: false, lastSequence: -1 },
  connect: () => {}, active: () => true, finished: () => {},
  dialogue: () => ({ acceptsSpeech: () => false, pause: () => interrupted++, interrupt: () => interrupted++,
    prompt: async () => undefined, digit: async () => undefined, close: () => '' }),
  transcribe: async () => { throw new Error('Pre-unlock speech must not be transcribed'); },
  synthesize: async function* (text, signal) { for await (const pcm of synthesizeCall(text, signal)) yield pcm; synthesized = true; },
}));
await new Promise(r => server.listen(0, '127.0.0.1', r));
const ws = new WebSocket('ws://127.0.0.1:' + server.address().port);
const send = event => ws.send(JSON.stringify({ sequenceNumber: String(++sequence), streamSid, ...event }));
ws.on('message', raw => {
  const message = JSON.parse(raw.toString());
  if (message.event === 'media') {
    frames++; const audio = Buffer.from(message.media.payload, 'base64');
    for (const byte of audio) if (byte !== 0xff && byte !== 0x7f) audibleBytes++;
    audio.fill(0);
  }
  if (message.event === 'mark') { marks++; send({ event: 'mark', mark: message.mark }); }
});
try {
  await once(ws, 'open');
  ws.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
  send({ event: 'start', start: { accountSid, callSid: sid, streamSid, tracks: ['inbound'],
    mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 }, customParameters: { attempt: nonce } } });
  for (let i = 0; i < 50; i++) {
    send({ event: 'media', media: { track: 'inbound', chunk: String(++chunk), timestamp: String(timestamp),
      payload: Buffer.alloc(160, i < 15 ? 0x80 : 0xff).toString('base64') } });
    timestamp += 20; await sleep(20);
  }
  const deadline = Date.now() + 20000;
  while (!synthesized && Date.now() < deadline) await sleep(50);
  await sleep(500);
  assert(synthesized, 'Real greeting synthesis did not finish');
  assert.equal(interrupted, 0); assert(frames > 0 && marks > 0 && audibleBytes > 1000);
  console.log(JSON.stringify({ realKokoroGreeting: 'passed', frames, acknowledgedSegments: marks, interruptions: interrupted }));
} finally {
  ws.terminate(); await new Promise(r => wss.close(r)); await new Promise(r => server.close(r));
}
