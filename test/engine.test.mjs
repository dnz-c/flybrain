// The lazy (catch-up) engine must reproduce the plain stepper's spikes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConnectome, loadNeurons, loadGroups } from '../src/sim/load-node.js';
import { Brain } from '../src/sim/lif.js';
import { Brain as RefBrain } from './lif-reference.js';
import { modelSetup } from '../src/sim/models.js';

test('lazy engine matches the reference stepper', () => {
  const { conn } = loadConnectome();
  const neurons = loadNeurons();
  const groups = loadGroups();
  const ch = k => groups.channels.find(c => c.key === k).idx;
  const fast = new Brain(conn), ref = new RefBrain(conn);
  for (const [model, channel, ms] of [['shiu2024', 'sugar', 400], ['stabilized', 'looming', 300], ['stabilized', 'wind', 300], ['shiu2024', 'heat', 250], ['adaptive', 'vinegar', 300]]) {
    const setup = modelSetup(model, neurons);
    fast.setModel(setup); ref.setModel(setup);
    const opts = { stimuli: [{ idx: ch(channel), rateHz: 150 }], durationMs: ms, seed: 3 };
    let t = Date.now(); const a = fast.runAll(opts); const tf = Date.now() - t;
    t = Date.now(); const b = ref.runAll(opts); const tr = Date.now() - t;
    let diffNeurons = 0, diffSpikes = 0;
    for (let i = 0; i < conn.n; i++) if (a.counts[i] !== b.counts[i]) { diffNeurons++; diffSpikes += Math.abs(a.counts[i] - b.counts[i]); }
    console.log(`  ${model}/${channel}: ${a.spikes.length} vs ${b.spikes.length} spikes, ${diffNeurons} neurons differ (${diffSpikes} spikes); lazy ${tf} ms, reference ${tr} ms`);
    assert.ok(diffSpikes <= Math.max(5, 0.01 * b.spikes.length), `${model}/${channel}: ${diffSpikes} spikes differ`);
  }
});
