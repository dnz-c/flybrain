import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConnectome, loadNeurons, loadGroups } from '../src/sim/load-node.js';
import { createContext, runJob } from '../src/sim/runner.js';
import { extractJson, encodeSchema, encodeSystem, decodeUser, compactReport } from '../src/protocol/prompts.js';
import { channelList, validateProgram } from '../src/protocol/stimulus.js';
import { moodOf } from '../src/protocol/report.js';
import { handleProxy } from '../src/llm/providers.js';

const { conn } = loadConnectome();
const neurons = loadNeurons();
const groups = loadGroups();
const ctx = createContext({ conn, neurons, groups });

test('streamed frames reassemble into exactly the final result', async () => {
  const frames = [];
  const out = await runJob(ctx, { program: { stimuli: [{ channel: 'sugar', rate_hz: 150, duration_ms: 300 }] }, seed: 5 }, { onFrames: f => frames.push(f) });
  const { result } = out;
  let next = 0;
  const spikes = [];
  for (const f of frames) {
    assert.equal(f.fromFrame, next, 'frames arrive in order without gaps');
    assert.equal(f.offsets[0], result.frameOffsets[f.fromFrame]);
    for (let k = 0; k < f.offsets.length; k++) assert.equal(f.offsets[k], result.frameOffsets[f.fromFrame + k]);
    spikes.push(...f.spikes);
    next = f.fromFrame + f.offsets.length - 1;
  }
  assert.equal(next, result.frames);
  assert.deepEqual(Int32Array.from(spikes), result.spikes);
  assert.equal(out.report.mood, 'hungry');
});

test('a newer job cancels an older one between chunks', async () => {
  let current = 1;
  const pause = () => new Promise(r => setImmediate(r));
  const a = runJob(ctx, { program: { stimuli: [{ channel: 'looming', duration_ms: 800 }] }, seed: 1 }, { pause, cancelled: () => current !== 1 });
  current = 2;
  const b = runJob(ctx, { program: { stimuli: [{ channel: 'sugar', duration_ms: 300 }] }, seed: 5 }, { pause, cancelled: () => current !== 2 });
  assert.equal(await a, null);
  const out = await b;
  const ref = await runJob(ctx, { program: { stimuli: [{ channel: 'sugar', duration_ms: 300 }] }, seed: 5 });
  assert.deepEqual(out.result.spikes, ref.result.spikes, 'the surviving run is unaffected by the cancelled one');
});

test('extractJson tolerates fences, prose and trailing commas', () => {
  assert.deepEqual(extractJson('```json\n{"a": 1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Sure! Here it is: {"a": [1, 2,], } hope that helps'), { a: [1, 2] });
  assert.throws(() => extractJson('no json here'), /no JSON object/);
  assert.throws(() => extractJson(''), /empty reply/);
});

test('LLM-shaped stimulus programs are normalised', () => {
  const { program, warnings } = validateProgram({
    stimuli: [{ channel: 'Sugar', rate_hz: '120', onset_ms: '0', duration_ms: 400 }, { channel: 'telepathy', rate_hz: 100 }],
    duration_ms: 100,
  }, groups);
  assert.deepEqual(program.stimuli, [{ channel: 'sugar', rate_hz: 120, onset_ms: 0, duration_ms: 400 }]);
  assert.ok(program.duration_ms >= 550, 'a quiet tail follows the last stimulus');
  assert.match(warnings[0], /telepathy/);
});

test('prompts carry every channel and a strict schema', () => {
  const keys = groups.channels.map(c => c.key);
  const sys = encodeSystem(channelList(groups));
  for (const k of keys) assert.ok(sys.includes(`- ${k} (`), `channel ${k} is described`);
  const schema = encodeSchema(keys);
  assert.deepEqual(schema.properties.stimuli.items.properties.channel.enum, keys);
  assert.equal(schema.additionalProperties, false);
});

test('decode prompt carries a compact, JSON-safe report', async () => {
  const out = await runJob(ctx, { program: { stimuli: [] }, seed: 1 });
  assert.equal(out.report.mood, 'oblivious');
  const user = decodeUser('What is 2+2?', out.report);
  const report = JSON.parse(user.slice(user.indexOf('{')));
  assert.deepEqual(report, JSON.parse(JSON.stringify(compactReport(out.report))));
  assert.equal(report.stimuli.length, 0);
});

test('mood is a fixed rule over the feelings', () => {
  const f = (o) => ['appetite', 'alarm', 'irritation', 'reward', 'punishment', 'arousal'].map(k => ({ key: k, value: o[k] || 0 }));
  assert.equal(moodOf(f({ appetite: 0.9, alarm: 0.2 }), {}, 10), 'hungry');
  assert.equal(moodOf(f({ appetite: 0.9 }), { detected: true }, 10), 'overwhelmed');
  assert.equal(moodOf(f({ arousal: 0.3 }), {}, 10), 'alert');
  assert.equal(moodOf(f({}), {}, 10), 'unmoved');
  assert.equal(moodOf(f({}), {}, 0), 'oblivious');
});

test('LLM proxy rejects unknown providers', async () => {
  await assert.rejects(handleProxy({ op: 'complete', cfg: { kind: 'nope' }, req: {} }), /Unknown provider/);
});

test('OpenAI-style model lists drop models that cannot chat', async () => {
  const { openaiModels } = await import('../src/llm/openai-compat.js');
  const real = globalThis.fetch;
  const reply = ids => async () => new Response(JSON.stringify({ data: ids.map(id => ({ id, object: 'model' })) }), { status: 200 });
  try {
    globalThis.fetch = reply(['whisper-1', 'gpt-5', 'chat-latest', 'text-embedding-3-small', 'gpt-image-1', 'tts-1-hd', 'omni-moderation-latest', 'gpt-5-mini', 'gpt-5']);
    assert.deepEqual(await openaiModels({ baseUrl: 'https://api.example/v1', apiKey: 'k' }), ['chat-latest', 'gpt-5', 'gpt-5-mini']);
    globalThis.fetch = reply(['nomic-embed-text']);   // nothing chat-like left: show everything rather than nothing
    assert.deepEqual(await openaiModels({ baseUrl: 'http://localhost:11434/v1' }), ['nomic-embed-text']);
  } finally {
    globalThis.fetch = real;
  }
});
