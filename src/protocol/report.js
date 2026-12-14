// Turns a simulation result into the "brain report": the only thing the decoder LLM may base the fly's
// answer on. Everything here is measured from spikes; the mood word is a fixed rule, not model output.
import { resolveStimulus } from './stimulus.js';

export const RATE_FLOOR = 10; // Hz: a readout's reference rate is never below this, so a trickle can't read as "max"
const RUNAWAY_SPIKES_PER_S = 3000; // downstream spikes/s still firing >= 100 ms after all input stopped

export const BEHAVIOURS = [
  { key: 'feed', label: 'Extend proboscis / feed', from: ['mn9', 'proboscis'] },
  { key: 'escape', label: 'Escape jump', from: ['gf', 'escape_dn'] },
  { key: 'groom', label: 'Groom antennae', from: ['groom_dn'] },
  { key: 'walk_forward', label: 'Walk forward', from: ['walk_fwd'] },
  { key: 'back_up', label: 'Back away', from: ['walk_back'] },
  { key: 'turn', label: 'Turn', from: ['steer', 'temp_dn'] },
];

export const FEELINGS = [
  { key: 'appetite', label: 'Appetite', from: ['mn9', 'proboscis'], about: 'feeding motor drive' },
  { key: 'alarm', label: 'Alarm', from: ['gf', 'escape_dn', 'walk_back', 'temp_dn'], about: 'escape and avoidance drive (escape jump, backing up, turning away from heat or cold)' },
  { key: 'irritation', label: 'Irritation', from: ['groom_dn'], about: 'grooming drive' },
  { key: 'reward', label: 'Reward', from: ['pam'], about: 'PAM dopamine (reward teaching signal)' },
  { key: 'punishment', label: 'Punishment', from: ['ppl1'], about: 'PPL1 dopamine (punishment teaching signal)' },
  { key: 'arousal', label: 'Arousal', from: ['oa'], about: 'octopamine plus brain-wide activity' },
];

const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;

export function buildReport({ result, program, groups, neurons, modelKey, calibration, warnings = [] }) {
  const dict = neurons.meta.dict;
  const n = neurons.meta.n;
  const frames = result.frames;
  const fo = result.frameOffsets, sp = result.spikes;
  const targets = program.stimuli.map(s => resolveStimulus(s, groups, neurons));
  const direct = targets.some(t => t.kind === 'direct');

  const stimulated = new Uint8Array(n);
  for (const t of targets) for (const i of t.idx) stimulated[i] = 1;

  // Response window: from the first stimulus onset to 50 ms after the last offset (whole run if no input).
  const firstOn = program.stimuli.length ? Math.min(...program.stimuli.map(s => s.onset_ms)) : 0;
  const lastOff = program.stimuli.length ? Math.max(...program.stimuli.map(s => s.onset_ms + s.duration_ms)) : frames;
  const w0 = Math.min(frames, Math.max(0, Math.floor(firstOn))), w1 = Math.min(frames, Math.ceil(lastOff + 50));
  const winS = Math.max(1, w1 - w0) / 1000;
  const cnt = new Uint32Array(n);
  for (let k = fo[w0]; k < fo[w1]; k++) cnt[sp[k]]++;

  let downstreamSpikes = 0, downstreamFired = 0, stimFired = 0, total = 0;
  for (let i = 0; i < n; i++) {
    const c = result.counts[i];
    total += c;
    if (!c) continue;
    if (stimulated[i]) stimFired++; else { downstreamFired++; downstreamSpikes += c; }
  }

  // Runaway: activity that keeps itself going after every input has stopped.
  let runaway = { detected: false };
  const t0 = Math.ceil(lastOff + 100);
  if (program.stimuli.length && frames - t0 >= 40) {
    let s = 0;
    for (let k = fo[t0]; k < fo[frames]; k++) if (!stimulated[sp[k]]) s++;
    const rate = s / ((frames - t0) / 1000);
    runaway = { detected: rate > RUNAWAY_SPIKES_PER_S, after_input_spikes_per_s: Math.round(rate) };
    if (runaway.detected) runaway.note = 'Activity kept itself going after all input stopped: a self-sustaining loop in the model (a known artifact of linear point-neuron models), not a meaningful response.';
  }

  // One pass over all spikes: 25 ms bins per readout group, plus each group's first spike after onset.
  const R = groups.readouts.length, BIN = 25, nb = Math.ceil(frames / BIN) + 1;
  const memb = new Map();
  groups.readouts.forEach((g, gi) => { for (const i of g.idx) { const l = memb.get(i); if (l) l.push(gi); else memb.set(i, [gi]); } });
  const bins = new Uint32Array(R * nb), first = new Int32Array(R).fill(-1);
  for (let f = 0; f < frames; f++) {
    const b = (f / BIN) | 0;
    for (let k = fo[f]; k < fo[f + 1]; k++) {
      const l = memb.get(sp[k]);
      if (!l) continue;
      for (const gi of l) { bins[gi * nb + b]++; if (first[gi] < 0 && f >= w0) first[gi] = f; }
    }
  }
  const cal = calibration?.[modelKey]?.ref || {};
  const readouts = groups.readouts.map((g, gi) => {
    let s = 0, fired = 0;
    for (const i of g.idx) { s += cnt[i]; if (result.counts[i]) fired++; }
    let peak = 0;
    for (let b = Math.floor(w0 / BIN); b * BIN < w1; b++) {
      const c = bins[gi * nb + b] + (b + 1 < nb ? bins[gi * nb + b + 1] : 0);
      peak = Math.max(peak, c / Math.max(1, g.idx.length) / ((2 * BIN) / 1000));
    }
    const rate = g.idx.length ? s / g.idx.length / winS : 0;
    const ref = Math.max(RATE_FLOOR, cal[g.key] || 0);
    return {
      key: g.key, label: g.label, neurons: g.idx.length, fired,
      mean_rate_hz: r1(rate), peak_rate_hz: r1(peak),
      ...(first[gi] >= 0 ? { first_spike_ms: first[gi] - Math.floor(firstOn) } : {}),
      drive: r2(Math.min(1, rate / ref)), reference_hz: r1(ref),
    };
  });
  const ro = new Map(readouts.map(r => [r.key, r]));
  const driveOf = keys => Math.max(0, ...keys.map(k => ro.get(k)?.drive ?? 0));

  const behaviours = BEHAVIOURS.map(b => {
    const drive = driveOf(b.from);
    const top = b.from.map(k => ro.get(k)).filter(Boolean).sort((a, c) => c.drive - a.drive)[0];
    return { key: b.key, label: b.label, drive, evidence: top ? `${top.label}: ${top.mean_rate_hz} Hz (reference ${top.reference_hz} Hz)` : '' };
  });

  const activityRef = calibration?.[modelKey]?.downstreamSpikesPerS || 1e5;
  const activity = Math.min(1, (downstreamSpikes / (frames / 1000 || 1)) / activityRef);
  const feelings = FEELINGS.map(f => {
    let v = driveOf(f.from);
    if (f.key === 'arousal') v = Math.max(v, r2(0.6 * activity));
    return { key: f.key, label: f.label, value: r2(v), about: f.about };
  });

  // Most active cell types outside the stimulated sensory neurons.
  const byType = new Map();
  for (let i = 0; i < n; i++) {
    if (!cnt[i] || stimulated[i]) continue;
    const t = dict.cell_type[neurons.cellType[i]] || `(${dict.super_class[neurons.superClass[i]] || 'unknown'})`;
    const o = byType.get(t) || { cell_type: t, super_class: dict.super_class[neurons.superClass[i]], neurons_fired: 0, spikes: 0 };
    o.neurons_fired++; o.spikes += cnt[i];
    byType.set(t, o);
  }
  const top = [...byType.values()].sort((a, b) => b.spikes - a.spikes).slice(0, 10)
    .map(o => ({ cell_type: o.cell_type, super_class: o.super_class, neurons_fired: o.neurons_fired, mean_rate_hz: r1(o.spikes / o.neurons_fired / winS) }));

  const regions = {};
  for (let i = 0; i < n; i++) if (cnt[i] && !stimulated[i]) { const k = dict.super_class[neurons.superClass[i]] || 'unknown'; regions[k] = (regions[k] || 0) + cnt[i]; }

  return {
    model: modelKey,
    duration_ms: Math.round(result.durationMs),
    stimuli: program.stimuli.map((s, k) => {
      const { neurons: listed, ...rest } = s;
      return { ...rest, ...(listed ? { root_ids: listed.map(i => neurons.rootIds?.[i] ?? String(i)) } : {}), label: targets[k].label, kind: targets[k].kind, ...(targets[k].about ? { about: targets[k].about } : {}), neurons: targets[k].idx.length };
    }),
    ...(direct ? { direct_activation: 'Some neurons were switched on directly by the experimenter, not through a sense (like optogenetic activation). Their own firing is the input, not a response.' } : {}),
    brain: {
      neurons_total: n,
      stimulated_neurons_fired: stimFired,
      downstream_neurons_fired: downstreamFired,
      percent_of_brain_fired: r2((100 * (stimFired + downstreamFired)) / n),
      total_spikes: total,
      downstream_spikes: downstreamSpikes,
      spikes_by_region: regions,
    },
    runaway,
    behaviours,
    feelings,
    mood: moodOf(feelings, runaway, downstreamFired),
    readouts,
    top_cell_types: top,
    ...(warnings.length ? { warnings } : {}),
  };
}

// Fixed rule from feelings to a word, so the "feeling" shown never comes from the LLM.
export function moodOf(feelings, runaway, downstreamFired) {
  if (runaway?.detected) return 'overwhelmed';
  const f = Object.fromEntries(feelings.map(x => [x.key, x.value]));
  const ranked = [
    ['alarmed', f.alarm], ['hungry', f.appetite], ['irritated', f.irritation],
    ['pleased', f.reward], ['displeased', f.punishment],
  ].sort((a, b) => b[1] - a[1]);
  if (ranked[0][1] >= 0.15) return ranked[0][0];
  if (f.arousal >= 0.15) return 'alert';
  return downstreamFired > 0 ? 'unmoved' : 'oblivious';
}
