// Calibration: runs every sensory channel through each model and stores, per model, the strongest mean
// rate each readout group reached (its "reference": drive 1.0) and the busiest non-runaway brain-wide
// activity. Also fills readout groups marked `calibrated` (antennal-grooming DNs) from the data.
import fs from 'node:fs';
import path from 'node:path';
import { loadConnectome, loadNeurons, loadGroups, DATA_DIR } from '../src/sim/load-node.js';
import { Brain } from '../src/sim/lif.js';
import { MODELS, modelSetup } from '../src/sim/models.js';
import { validateProgram, toEngineStimuli } from '../src/protocol/stimulus.js';
import { buildReport } from '../src/protocol/report.js';

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
const { conn } = loadConnectome();
const neurons = loadNeurons();
const groups = loadGroups();
const D = neurons.meta.dict;
const brain = new Brain(conn);
const RATE = 150, STIM_MS = 500, RUN_MS = 800;

function run(modelKey, channel) {
  const { program } = validateProgram({ stimuli: [{ channel, rate_hz: RATE, duration_ms: STIM_MS }], duration_ms: RUN_MS }, groups);
  brain.setModel(modelSetup(modelKey, neurons));
  const result = brain.runAll({ stimuli: toEngineStimuli(program, groups), durationMs: program.duration_ms, seed: 7 });
  return { program, result };
}

// 1. Grooming DNs: descending neurons most specifically driven by the JO-C/E (wind) channel, in the
//    published model (Shiu et al. linked JO-C/E -> antennal grooming).
for (const g of groups.readouts.filter(r => r.calibrateFrom)) {
  const rates = {};
  for (const c of groups.channels) {
    const { result } = run('shiu2024', c.key);
    rates[c.key] = result.counts;
  }
  const cands = [];
  for (let i = 0; i < neurons.meta.n; i++) {
    if (D.super_class[neurons.superClass[i]] !== 'descending') continue;
    const own = rates[g.calibrateFrom][i];
    let other = 0;
    for (const k of Object.keys(rates)) if (k !== g.calibrateFrom) other = Math.max(other, rates[k][i]);
    if (own * 1000 / RUN_MS > 20) cands.push({ i, score: own - other, own });
  }
  cands.sort((a, b) => b.score - a.score);
  g.idx = cands.slice(0, 6).filter(c => c.score > 0).map(c => c.i);
  log(`${g.key}: ${g.idx.map(i => `${D.cell_type[neurons.cellType[i]]}(${Math.round(rates[g.calibrateFrom][i] * 1000 / RUN_MS)}Hz)`).join(', ')}`);
  if (!g.idx.length) throw new Error(`no neurons found for ${g.key}`);
}

// 2. Reference rates per model.
const calibration = {};
for (const modelKey of Object.keys(MODELS)) {
  const ref = {};
  let busiest = 0;
  const lines = [];
  for (const c of groups.channels) {
    const { program, result } = run(modelKey, c.key);
    const rep = buildReport({ result, program, groups, neurons, modelKey, calibration: null });
    for (const r of rep.readouts) ref[r.key] = Math.max(ref[r.key] || 0, r.mean_rate_hz);
    const sps = rep.brain.downstream_spikes / (rep.duration_ms / 1000);
    if (!rep.runaway.detected) busiest = Math.max(busiest, sps);
    lines.push(`${c.key.padEnd(8)} fired ${String(rep.brain.downstream_neurons_fired).padStart(6)}${rep.runaway.detected ? ' RUNAWAY' : ''} | ${rep.readouts.filter(r => r.mean_rate_hz > 0).map(r => `${r.key} ${r.mean_rate_hz}`).join(', ')}`);
  }
  calibration[modelKey] = { ref, downstreamSpikesPerS: Math.round(busiest), stimulus: { rate_hz: RATE, duration_ms: STIM_MS } };
  log(`model ${modelKey}\n  ${lines.join('\n  ')}\n  ref: ${JSON.stringify(ref)}`);
}
groups.calibration = calibration;
fs.writeFileSync(path.join(DATA_DIR, 'groups.json'), JSON.stringify(groups, null, 1));
log('wrote groups.json');
