import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadConnectome, loadNeurons, loadGroups } from '../src/sim/load-node.js';
import { Brain } from '../src/sim/lif.js';
import { modelSetup } from '../src/sim/models.js';
import { validateProgram, toEngineStimuli } from '../src/protocol/stimulus.js';
import { buildReport } from '../src/protocol/report.js';

let conn, neurons, groups, brain;
before(() => {
  ({ conn } = loadConnectome());
  neurons = loadNeurons();
  groups = loadGroups();
  brain = new Brain(conn);
});

const ro = key => groups.readouts.find(r => r.key === key).idx;
function simulate(model, stimuli, durationMs = 1000, seed = 1) {
  const { program } = validateProgram({ stimuli, duration_ms: durationMs }, groups);
  brain.setModel(modelSetup(model, neurons));
  const result = brain.runAll({ stimuli: toEngineStimuli(program, groups), durationMs: program.duration_ms, seed });
  return { result, program, report: buildReport({ result, program, groups, neurons, modelKey: model, calibration: groups.calibration }) };
}
const rateOf = (result, idx, ms) => idx.reduce((a, i) => a + result.counts[i], 0) / idx.length / (ms / 1000);

test('connectome decodes completely', () => {
  assert.equal(conn.n, 138639);
  assert.equal(conn.m, 15091983);
  assert.equal(conn.offsets[conn.n], conn.m);
});

test('no input: the brain stays silent', () => {
  const { result } = simulate('shiu2024', [], 300);
  assert.equal(result.spikes.length, 0);
});

test('Shiu et al. 2024: sugar GRNs at 150 Hz drive MN9; bitter does not', () => {
  const sugar = simulate('shiu2024', [{ channel: 'sugar', rate_hz: 150, duration_ms: 1000 }], 1000);
  const mn9 = ro('mn9');
  for (const i of mn9) assert.ok(sugar.result.counts[i] > 20, `MN9 neuron ${i} fired ${sugar.result.counts[i]} spikes`);
  const bitter = simulate('shiu2024', [{ channel: 'bitter', rate_hz: 150, duration_ms: 1000 }], 1000);
  assert.equal(mn9.reduce((a, i) => a + bitter.result.counts[i], 0), 0);
});

test('looming drives the giant fiber (both models)', () => {
  for (const model of ['shiu2024', 'stabilized']) {
    const { result } = simulate(model, [{ channel: 'looming', rate_hz: 150, duration_ms: 500 }], 700);
    assert.ok(rateOf(result, ro('gf'), 500) > 50, `${model}: GF rate ${rateOf(result, ro('gf'), 500)}`);
  }
});

test('stabilized model keeps feeding and grooming responses', () => {
  const sugar = simulate('stabilized', [{ channel: 'sugar', rate_hz: 150, duration_ms: 500 }], 700);
  assert.ok(rateOf(sugar.result, ro('mn9'), 500) > 15);
  assert.equal(sugar.report.mood, 'hungry');
  const wind = simulate('stabilized', [{ channel: 'wind', rate_hz: 150, duration_ms: 500 }], 700);
  assert.ok(rateOf(wind.result, ro('groom_dn'), 500) > 10);
});

test('runaway detection: original model + heat self-sustains; stabilized geosmin does not', () => {
  const heat = simulate('shiu2024', [{ channel: 'heat', rate_hz: 150, duration_ms: 200 }], 600);
  assert.equal(heat.report.runaway.detected, true);
  assert.equal(heat.report.mood, 'overwhelmed');
  const geo = simulate('stabilized', [{ channel: 'geosmin', rate_hz: 150, duration_ms: 200 }], 600);
  assert.equal(geo.report.runaway.detected, false);
});

test('stabilized model: heat and cold settle (antennal-lobe local neurons follow their predicted transmitter)', () => {
  for (const channel of ['heat', 'cold']) {
    const r = simulate('stabilized', [{ channel, rate_hz: 150, duration_ms: 400 }], 700);
    assert.equal(r.report.runaway.detected, false, `${channel} should not run away`);
  }
  assert.equal(neurons.meta.signFix.al_local, 52, 'AL local neuron sign corrections');
});

test('same seed gives identical spikes; different seed differs', () => {
  const s = [{ channel: 'sugar', rate_hz: 100, duration_ms: 300 }];
  const a = simulate('stabilized', s, 400, 5).result.spikes;
  const b = simulate('stabilized', s, 400, 5).result.spikes;
  const c = simulate('stabilized', s, 400, 6).result.spikes;
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('stimulus validation clamps, drops unknown channels and keeps a quiet tail', () => {
  const { program, warnings } = validateProgram({ stimuli: [
    { channel: 'sugar', rate_hz: 999, duration_ms: 5000 },
    { channel: 'telepathy', rate_hz: 100 },
  ], duration_ms: 100 }, groups);
  assert.equal(program.stimuli.length, 1);
  assert.equal(program.stimuli[0].rate_hz, 300);
  assert.ok(program.duration_ms <= 2000);
  assert.ok(program.duration_ms >= program.stimuli[0].onset_ms + program.stimuli[0].duration_ms + 150);
  assert.ok(warnings.some(w => w.includes('telepathy')));
});

test('benchmark: ms per simulated second', () => {
  for (const [model, channel] of [['stabilized', 'looming'], ['stabilized', 'dimming'], ['shiu2024', 'vinegar']]) {
    const t = Date.now();
    simulate(model, [{ channel, rate_hz: 150, duration_ms: 1000 }], 1000);
    console.log(`  ${model}/${channel}: ${Date.now() - t} ms per simulated second`);
  }
});

// The reflexes the brain's wiring supports, which every model has to produce. Each sense must drive its own
// behaviour more than any other. Temperature is left out for the published model: there it runs away.
const top = rep => [...rep.behaviours].sort((a, b) => b.drive - a.drive)[0];
const drive = (rep, key) => rep.behaviours.find(b => b.key === key).drive;
for (const model of ['stabilized', 'adaptive', 'shiu2024']) {
  test(`reflexes: ${model}`, () => {
    const run = (channel, ms = 400) => simulate(model, [{ channel, rate_hz: 150, duration_ms: ms }], ms + 150, 7).report;
    const sugar = run('sugar');
    assert.equal(top(sugar).key, 'feed', 'sugar -> extend the proboscis');
    assert.ok(drive(sugar, 'feed') > 0.5);
    const looming = run('looming');
    assert.equal(top(looming).key, 'escape', 'looming shadow -> escape');
    assert.ok(drive(looming, 'escape') > 0.5);
    const wind = run('wind');
    assert.equal(top(wind).key, 'groom', 'wind on the antennae -> groom');
    assert.ok(drive(wind, 'groom') > 0.5);
    const bitter = run('bitter');
    assert.ok(drive(bitter, 'feed') < 0.15, 'bitter -> no feeding');
    const sour = simulate(model, [{ channel: 'sugar', rate_hz: 150, duration_ms: 400 }, { channel: 'bitter', rate_hz: 150, duration_ms: 400 }], 550, 7).report;
    assert.ok(drive(sour, 'feed') < 0.25 && drive(sour, 'feed') <= 0.4 * drive(sugar, 'feed'), `sugar spoiled by bitter or acid -> feeding collapses (drive ${drive(sour, 'feed')})`);
    // In the adaptive model bitter's veto is weaker (its inhibitory neurons adapt too): a few MN9 spikes remain.
    if (model !== 'adaptive') assert.notEqual(sour.mood, 'hungry');
    if (model === 'shiu2024') return;
    for (const channel of ['heat', 'cold']) {
      const r = run(channel);
      assert.equal(r.runaway.detected, false, `${channel} settles`);
      assert.equal(top(r).key, 'turn', `${channel} -> turn away (DNb05)`);
      assert.ok(drive(r, 'turn') > 0.25);
      assert.equal(r.mood, 'alarmed');
    }
  });
}

test('adaptive model: smells and humidity that run away in the stabilized model settle', () => {
  for (const channel of ['vinegar', 'co2']) {
    const r = simulate('adaptive', [{ channel, rate_hz: 150, duration_ms: 400 }], 700, 7).report;
    assert.equal(r.runaway.detected, false, `${channel} settles`);
  }
  for (const sense of ['ORN_DC1', 'ORN_VA2', 'TRN_VP1m', 'HRN_VP4']) {
    const { program } = validateProgram({ stimuli: [{ sense, rate_hz: 150, duration_ms: 400 }], duration_ms: 700 }, groups, neurons);
    brain.setModel(modelSetup('adaptive', neurons));
    const result = brain.runAll({ stimuli: toEngineStimuli(program, groups, neurons), durationMs: program.duration_ms, seed: 7 });
    const rep = buildReport({ result, program, groups, neurons, modelKey: 'adaptive', calibration: groups.calibration });
    assert.equal(rep.runaway.detected, false, `${sense} settles`);
  }
});
