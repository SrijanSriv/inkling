import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import http from 'node:http';
import https from 'node:https';
import { mulawToWav, pcmToMulaw, PhoneVad } from '../../src/calling-audio.ts';

// This probe imports no application config, opens no files, and permits no provider or playback calls.
http.request = https.request = () => { throw new Error('Network forbidden in audio probes'); };
globalThis.fetch = () => { throw new Error('Network forbidden in audio probes'); };
const nativeSpawn = childProcess.spawn, children = [];
childProcess.spawn = (...args) => { const child = nativeSpawn(...args); children.push(child); return child; };
syncBuiltinESMExports();
const alive = () => new AbortController().signal;
const silence = Buffer.alloc(160, 255);
const voice = Buffer.alloc(160, 160);
const results = [];
async function check(name, run) { await run(); results.push(name); console.log(`PASS ${name}`); }
function decode(byte) {
  const value = ~byte & 255, magnitude = (((value & 15) << 3) + 132) << ((value >> 4) & 7);
  return value & 128 ? 132 - magnitude : magnitude - 132;
}
function rmsMulaw(bytes, skip = 0) {
  let sum = 0, n = 0;
  for (let at = skip; at < bytes.length - skip; at++) { const sample = decode(bytes[at]); sum += sample * sample; n++; }
  return Math.sqrt(sum / n);
}
function tone(hz, samples = 24_000) {
  const pcm = Buffer.alloc(samples * 2);
  for (let at = 0; at < samples; at++) pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * hz * at / 24_000) * 12_000), at * 2);
  return pcm;
}
function fixture() {
  const utterances = []; let onsets = 0, overlong = 0;
  const vad = new PhoneVad({ speech: () => onsets++, utterance: bytes => utterances.push(bytes), tooLong: () => overlong++ });
  const frames = (count, value = silence) => { for (let at = 0; at < count; at++) vad.push(value); };
  const wipe = () => { vad.close(); for (const clip of utterances) clip.fill(0); };
  return { vad, frames, utterances, wipe, onsets: () => onsets, overlong: () => overlong };
}
function validateWav(wav, bytes) {
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.readUInt32LE(4) + 8, wav.length);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt '); assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1); assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16_000); assert.equal(wav.readUInt32LE(28), 32_000);
  assert.equal(wav.readUInt16LE(32), 2); assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data'); assert.equal(wav.readUInt32LE(40), bytes * 4);
  assert.equal(wav.length, 44 + bytes * 4);
}
function noConverterChildren() {
  for (const child of children) {
    if (child.pid !== undefined) assert.throws(() => process.kill(child.pid, 0), error => error.code === 'ESRCH', 'Converter child must be reaped');
  }
}
async function ffmpegDecode(raw) {
  const child = spawn('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'pipe',
    '-f', 'mulaw', '-ar', '8000', '-ac', '1', '-i', 'pipe:0', '-f', 's16le', '-c:a', 'pcm_s16le', 'pipe:1'],
  { stdio: ['pipe', 'pipe', 'ignore'] });
  const chunks = []; let size = 0;
  child.stdout.on('data', chunk => { size += chunk.length; if (size > raw.length * 2) child.kill('SIGKILL'); chunks.push(chunk); });
  child.stdin.on('error', () => {});
  const result = new Promise((resolve, reject) => {
    child.once('error', reject); child.once('close', code => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error('ffmpeg reference failed')));
  });
  child.stdin.end(raw);
  try { return await result; } finally { for (const chunk of chunks) chunk.fill(0); }
}
async function brokenConverter(script, run) {
  const original = childProcess.spawn;
  childProcess.spawn = (command, args, options) => {
    assert.equal(command, 'ffmpeg'); assert.equal(options.shell, undefined);
    assert.equal(args[args.indexOf('-i') + 1], 'pipe:0'); assert.equal(args.at(-1), 'pipe:1');
    return original(process.execPath, ['-e', script], options);
  };
  syncBuiltinESMExports();
  try { await run(); }
  finally { childProcess.spawn = original; syncBuiltinESMExports(); }
}

await check('ffmpeg produces a complete 16 kHz PCM WAV and preserves caller input', async () => {
  const raw = Buffer.alloc(8_000, 255), original = Buffer.from(raw);
  const wav = await mulawToWav(raw, alive());
  try { validateWav(wav, raw.length); assert(wav.subarray(44).every(byte => byte === 0)); assert.deepEqual(raw, original); }
  finally { raw.fill(0); original.fill(0); wav.fill(0); }
});
await check('G.711 vectors agree with real ffmpeg and resampling preserves steady levels', async () => {
  const codes = [255, 127, 254, 126, 0, 128, 16, 144, 32, 160, 64, 192, 96, 224];
  const vector = Buffer.from(codes), decoded = await ffmpegDecode(vector);
  try { for (let at = 0; at < vector.length; at++) assert.equal(decoded.readInt16LE(at * 2), decode(vector[at])); }
  finally { vector.fill(0); decoded.fill(0); }
  for (const code of codes) {
    const raw = Buffer.alloc(800, code), wav = await mulawToWav(raw, alive());
    try {
      validateWav(wav, raw.length);
      for (let at = 200; at < 1_300; at++) assert(Math.abs(wav.readInt16LE(44 + at * 2) - decode(code)) <= 2);
    } finally { raw.fill(0); wav.fill(0); }
  }
});
await check('PCM resampling has correct sample counts including short and unaligned durations', async () => {
  for (const samples of [1, 2, 3, 4, 47, 160, 480, 24_000]) {
    const pcm = Buffer.alloc(samples * 2), raw = await pcmToMulaw(pcm, alive());
    try { assert.equal(raw.length, Math.ceil(samples / 3)); assert(raw.every(byte => decode(byte) === 0)); }
    finally { pcm.fill(0); raw.fill(0); }
  }
  for (const samples of [1, 2, 3, 47, 160]) {
    const input = Buffer.alloc(samples, 255), wav = await mulawToWav(input, alive());
    try { validateWav(wav, samples); } finally { input.fill(0); wav.fill(0); }
  }
});
await check('resampler rejects aliases above narrowband Nyquist and retains speech-band tone', async () => {
  const low = tone(1_000), high = tone(6_000), lowOriginal = Buffer.from(low);
  const pass = await pcmToMulaw(low, alive()), rejected = await pcmToMulaw(high, alive());
  try {
    assert.deepEqual(low, lowOriginal); assert.equal(pass.length, 8_000); assert.equal(rejected.length, 8_000);
    assert(rmsMulaw(pass, 160) > 7_000); assert(rmsMulaw(rejected, 160) < rmsMulaw(pass, 160) * 0.01);
    assert.notEqual(pass.toString('ascii', 0, 4), 'RIFF');
  } finally { for (const buffer of [low, high, lowOriginal, pass, rejected]) buffer.fill(0); }
});
await check('codec size guards and cancellation reject without retaining child processes', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(mulawToWav(silence, controller.signal));
  await assert.rejects(pcmToMulaw(Buffer.alloc(2), controller.signal));
  for (const input of [Buffer.alloc(0), Buffer.alloc(120_001)]) await assert.rejects(mulawToWav(input, alive()), /size/);
  for (const input of [Buffer.alloc(0), Buffer.alloc(3), Buffer.alloc(2_160_002)]) await assert.rejects(pcmToMulaw(input, alive()), /size/);
  const ongoing = new AbortController(), audio = Buffer.alloc(2_160_000);
  const pending = pcmToMulaw(audio, ongoing.signal); ongoing.abort();
  await assert.rejects(pending, /abort/); audio.fill(0);
  noConverterChildren();
});
await check('excess converter output, diagnostics, bad exits, and missing ffmpeg fail and reap the child', async () => {
  await brokenConverter('process.stdin.resume(); process.stdout.write(Buffer.alloc(65536)); setInterval(() => {}, 1000);',
    () => assert.rejects(mulawToWav(silence, alive()), /output exceeded/));
  await brokenConverter('process.stdin.resume(); process.stderr.write(Buffer.alloc(20000)); setInterval(() => {}, 1000);',
    () => assert.rejects(mulawToWav(silence, alive()), /diagnostics exceeded/));
  await brokenConverter('process.exit(3);', () => assert.rejects(mulawToWav(silence, alive()), /failed/));
  const originalPath = process.env.PATH;
  process.env.PATH = '/not-an-installed-phone-converter';
  try { await assert.rejects(mulawToWav(silence, alive()), /unavailable/); }
  finally { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath; }
  noConverterChildren();
});
await check('a stalled converter is forcibly stopped by its own finite deadline', async () => {
  await brokenConverter('process.stdin.resume(); setInterval(() => {}, 1000);',
    () => assert.rejects(mulawToWav(silence, alive()), /timed out/));
  noConverterChildren();
});
await check('silence and brief noise do not become utterances; onset interrupts at 120 ms', () => {
  const f = fixture();
  try {
    f.frames(5_000); assert.equal(f.onsets(), 0); assert.equal(f.utterances.length, 0);
    f.frames(5, voice); assert.equal(f.onsets(), 0); f.frames(1); f.frames(5, voice); assert.equal(f.onsets(), 0);
    f.frames(1, voice); assert.equal(f.onsets(), 1); f.frames(35); assert.equal(f.utterances.length, 0);
  } finally { f.wipe(); }
});
await check('VAD retains 200 ms preroll, a minimum voiced segment, and exactly 700 ms trailing silence', () => {
  const f = fixture();
  try {
    f.frames(20); f.frames(15, voice); f.frames(34);
    assert.equal(f.onsets(), 1); assert.equal(f.utterances.length, 0); f.frames(1);
    assert.equal(f.utterances.length, 1); const clip = f.utterances[0];
    assert.equal(clip.length, (10 + 15 + 35) * 160);
    assert(clip.subarray(0, 10 * 160).every(byte => byte === 255));
    assert(clip.subarray(10 * 160, 25 * 160).every(byte => byte === 160));
    f.vad.reset(); assert(clip.some(byte => byte === 160), 'Callback audio stays owned by its recipient after reset');
    f.frames(15, voice); f.frames(35); assert.equal(f.utterances.length, 2);
  } finally { f.wipe(); }
});
await check('partial frame chunks and grouped chunks preserve the same complete utterance', () => {
  const f = fixture(), bytes = Buffer.concat([Buffer.alloc(1_600, 255), Buffer.alloc(2_400, 160), Buffer.alloc(5_600, 255)]);
  try {
    const sizes = [1, 159, 35, 2_001, 7, 800, 3_200]; let at = 0, i = 0;
    while (at < bytes.length) { const end = Math.min(bytes.length, at + sizes[i++ % sizes.length]); f.vad.push(bytes.subarray(at, end)); at = end; }
    assert.equal(f.onsets(), 1); assert.equal(f.utterances.length, 1); assert.deepEqual(f.utterances[0], bytes);
  } finally { bytes.fill(0); f.wipe(); }
});
await check('overlong input discards the whole instruction and its continuing suffix until silence', () => {
  const f = fixture();
  try {
    f.frames(20); f.frames(800, voice); assert.equal(f.overlong(), 1); assert.equal(f.utterances.length, 0);
    f.frames(2_000, voice); f.frames(34); f.frames(15, voice); f.frames(35);
    assert.equal(f.overlong(), 1); assert.equal(f.onsets(), 1); assert.equal(f.utterances.length, 0);
    f.frames(15, voice); f.frames(35); assert.equal(f.onsets(), 2); assert.equal(f.utterances.length, 1);
    assert(f.utterances[0].length < 120_000);
  } finally { f.wipe(); }
});
await check('malformed input resets audio; reset and close discard pending frames', () => {
  const f = fixture();
  try {
    for (const invalid of [Buffer.alloc(0), Buffer.alloc(8_001), new Uint8Array(160), 'not audio', null]) {
      f.frames(6, voice); assert.throws(() => f.vad.push(invalid), /chunk/); f.frames(35);
      assert.equal(f.utterances.length, 0);
    }
    f.vad.push(voice.subarray(0, 80)); f.vad.reset(); f.frames(5, voice); f.frames(35); assert.equal(f.utterances.length, 0);
    f.vad.close(); f.vad.close(); f.vad.reset(); assert.throws(() => f.vad.push(voice), /closed/);
  } finally { f.wipe(); }
});
await check('callback failures wipe in-progress audio and do not poison the next clip', () => {
  let fail = true, complete = 0;
  const vad = new PhoneVad({ speech: () => { if (fail) throw new Error('callback failed'); }, utterance: clip => { complete++; clip.fill(0); }, tooLong: () => {} });
  try {
    assert.throws(() => { for (let at = 0; at < 6; at++) vad.push(voice); }, /callback failed/);
    fail = false; for (let at = 0; at < 15; at++) vad.push(voice); for (let at = 0; at < 35; at++) vad.push(silence);
    assert.equal(complete, 1);
  } finally { vad.close(); }
});
silence.fill(0); voice.fill(0);
console.log(`Passed ${results.length} phone audio checks (synthetic audio; no providers, messages, files, or playback).`);
