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

test('prompts carry every channel and sensory type, and a strict schema', async () => {
  const { sensoryCatalogue, catalogueText } = await import('../src/protocol/senses.js');
  const keys = groups.channels.map(c => c.key);
  const { choosableSenses } = await import('../src/protocol/senses.js');
  const cat = choosableSenses(sensoryCatalogue(neurons));
  assert.ok(!cat.some(e => e.name === 'R1-6'), 'photoreceptors are not offered');
  const sys = encodeSystem(channelList(groups), catalogueText(cat));
  for (const k of keys) assert.ok(sys.includes(`- ${k}: `), `channel ${k} is described`);
  for (const e of cat) assert.ok(sys.includes(` ${e.name} [${e.count}`), `${e.name} is listed`);
  const names = [...keys, ...cat.map(e => e.name)];
  const schema = encodeSchema(names);
  assert.deepEqual(schema.properties.stimuli.items.properties.sense.enum, names);
  assert.equal(schema.additionalProperties, false);
  assert.ok(sys.length / 3.6 < 4000, `the encode prompt stays small (${Math.round(sys.length / 3.6)} tokens)`);
});

test('the sensory catalogue comes from the annotations', async () => {
  const { sensoryCatalogue } = await import('../src/protocol/senses.js');
  const cat = sensoryCatalogue(neurons);
  assert.ok(cat.length > 150, `${cat.length} sensory types`);
  const get = n => cat.byName.get(n.toLowerCase());
  assert.equal(get('LB3c').func, 'sugar');
  assert.equal(get('LB3c').modality, 'gustatory');
  assert.match(get('ORN_DA2').note, /geosmin/);
  assert.equal(get('HRN_VP4').func, 'dry');
  assert.equal(get('TRN_VP2').modality, 'thermosensory');
  assert.equal(get('DNp01'), undefined, 'descending neurons are not senses');
  assert.equal(get('PAM08'), undefined);
});

test('the LLM path accepts senses and sensory neuron types only', () => {
  const { program, warnings } = validateProgram({
    stimuli: [
      { sense: 'sugar', rate_hz: 120 },          // a ready-made sense
      { sense: 'orn_da2', rate_hz: 80 },         // a sensory neuron type, any case
      { sense: 'DNp01' },                        // not sensory: refused
      { root_ids: [neurons.rootIds[0]] },        // listed neurons: refused
    ],
  }, groups, neurons, { sensoryOnly: true });
  assert.deepEqual(program.stimuli.map(s => s.channel ?? s.cell_type), ['sugar', 'ORN_DA2']);
  assert.equal(warnings.length, 2, warnings.join(' | '));
  assert.match(warnings[0], /DNp01 is not a sensory neuron type/);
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

test('stimuli can target a cell type or listed neurons directly', async () => {
  const { findCellType } = await import('../src/protocol/targets.js');
  const gf = findCellType(neurons, 'DNp01');
  assert.ok(gf && gf.idx.length === 2, 'DNp01 (giant fiber) is a pair');
  const roots = gf.idx.map(i => neurons.rootIds[i]);
  const { program, warnings } = validateProgram({
    stimuli: [
      { cell_type: 'dnp01', rate_hz: 120 },                 // case-insensitive, normalised to the FlyWire name
      { root_ids: [roots[0], '123', 7] },                    // unknown id and a number (ids must be strings) dropped
      { neurons: [gf.idx[1], gf.idx[1], -4, 1e9] },          // duplicates and out-of-range indices dropped
      { cell_type: 'not-a-type' },
      { rate_hz: 50 },
    ],
  }, groups, neurons);
  assert.deepEqual(program.stimuli.map(s => s.cell_type ?? s.neurons), ['DNp01', [gf.idx[0]], [gf.idx[1]]]);
  assert.equal(program.stimuli[0].rate_hz, 120);
  assert.equal(warnings.length, 4, warnings.join(' | '));
  assert.match(warnings.join(' '), /unknown cell type "not-a-type"/);
  assert.match(warnings.join(' '), /no channel, cell_type or neurons/);
  // Without the neuron table (the LLM path) only senses are accepted.
  const llm = validateProgram({ stimuli: [{ cell_type: 'DNp01' }, { channel: 'sugar' }] }, groups);
  assert.deepEqual(llm.program.stimuli.map(s => s.channel), ['sugar']);
  assert.match(llm.warnings[0], /only senses/);
});

test('activating the giant fiber directly drives the escape readout', async () => {
  const out = await runJob(ctx, { program: { stimuli: [{ cell_type: 'DNp01', rate_hz: 150, duration_ms: 300 }] }, seed: 3 });
  const r = out.report;
  assert.equal(r.stimuli[0].kind, 'direct');
  assert.equal(r.stimuli[0].neurons, 2);
  assert.ok(r.direct_activation, 'the report says the input was not sensed');
  const gf = r.readouts.find(x => x.key === 'gf');
  assert.ok(gf.mean_rate_hz > 50, `giant fiber at ${gf.mean_rate_hz} Hz`);
  assert.ok(r.behaviours.find(b => b.key === 'escape').drive > 0.5);
  assert.equal(compactReport(r).stimuli[0].kind, 'direct');
  // A sensory type driven the same way is a sense: what the fly's own receptors would do.
  const smell = await runJob(ctx, { program: { stimuli: [{ cell_type: 'ORN_DA2', rate_hz: 150, duration_ms: 300 }] }, seed: 3 });
  assert.equal(smell.report.stimuli[0].kind, 'sense');
  assert.match(smell.report.stimuli[0].about, /geosmin/);
  assert.equal(smell.report.stimuli[0].label, 'geosmin (ORN_DA2 ×39)');
  assert.equal(smell.report.direct_activation, undefined);
  assert.match(compactReport(smell.report).stimuli[0].detects, /geosmin/);
  // A listed neuron by root id reports its root id back.
  const one = await runJob(ctx, { program: { stimuli: [{ root_ids: [neurons.rootIds[0]] }] }, seed: 3 });
  assert.deepEqual(one.report.stimuli[0].root_ids, [neurons.rootIds[0]]);
});
