import assert from 'node:assert/strict';
import { geminiResponses } from '../../src/gemini.ts';

process.env.GEMINI_API_KEY = 'synthetic-key-only';
const originalFetch = globalThis.fetch;
let calls = 0, handler;
globalThis.fetch = async () => { calls++; return handler(); };
const failure = status => new Response(JSON.stringify({ error: { message: 'Synthetic provider unavailable', code: status } }),
  { status, headers: { 'content-type': 'application/json' } });
const success = () => new Response('data: ' + JSON.stringify({ id: 'chat_synthetic', object: 'chat.completion.chunk',
  created: 1, model: 'synthetic', choices: [{ index: 0, delta: { content: 'A synthetic answer.' }, finish_reason: 'stop' }] })
  + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
const request = signal => geminiResponses().stream({ model: 'synthetic', input: 'Synthetic greeting.' }, { signal });
try {
  handler = () => calls === 1 ? failure(503) : success();
  const stream = request();
  assert.equal((await stream.finalResponse()).output_text, 'A synthetic answer.');
  await stream.finalResponse(); assert.equal(calls, 2);
  console.log('PASS initial 503 retries once before output; finalResponse cannot replay the request');
  for (const status of [429, 400, 503]) {
    calls = 0; handler = () => failure(status);
    await assert.rejects(request().finalResponse(), error => error.status === status);
    assert.equal(calls, status === 503 ? 2 : 1);
  }
  console.log('PASS repeated unavailability is bounded; quota and bad requests never retry');
  calls = 0;
  const controller = new AbortController();
  handler = () => { controller.abort(); return failure(503); };
  await assert.rejects(request(controller.signal).finalResponse()); assert.equal(calls, 1);
  console.log('PASS cancellation prevents a second provider request');
  calls = 0;
  handler = () => new Response('data: ' + JSON.stringify({ id: 'partial', created: 1, model: 'synthetic',
    choices: [{ index: 0, delta: { content: 'Incomplete' }, finish_reason: null }] }) + '\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
  await assert.rejects(request().finalResponse(), /before completion/); assert.equal(calls, 1);
  console.log('PASS interrupted response bodies never restart generation');
} finally { globalThis.fetch = originalFetch; }
