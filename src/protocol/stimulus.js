// Stimulus programs: what an LLM (or a person, or an MCP client) applies to the fly.
//   { stimuli: [{ <target>, rate_hz, onset_ms, duration_ms }], duration_ms, rationale? }
// Each stimulus has one target:
//   { channel: "sugar" }        a sense: the fly's own sensory neurons for it
//   { cell_type: "DNp01" }      every neuron of a FlyWire cell type, switched on directly
//   { neurons: [12, 345] }      neurons by index in this app, switched on directly
//   { root_ids: ["7205…"] }     neurons by FlyWire root id (strings); normalised to { neurons }
//   { sense: "ORN_DA2" }        what the LLM writes: a channel key or a sensory neuron type; normalised to one of the above
// Cell types and neurons need the neuron table (the `neurons` argument). A sensory cell type (see senses.js) is a
// sense: it is what the fly's own receptors would do. Any other target is direct activation, which skips the
// senses like the optogenetic experiments in Shiu et al. 2024. The LLM path passes { sensoryOnly: true }.
import { findCellType, rootIndex, cellTypeOf } from './targets.js';
import { sensoryCatalogue, describeSense, shortSense } from './senses.js';

export const LIMITS = Object.freeze({ maxRateHz: 300, maxDurationMs: 2000, minTailMs: 150, maxStimuli: 8, maxListed: 100 });

export function channelList(groups) {
  return groups.channels.map(c => ({ key: c.key, label: c.label, sense: c.sense, about: c.about, neurons: c.idx.length }));
}

function parseTarget(s, groups, neurons, warnings, sensoryOnly) {
  if (s?.sense != null && s.channel == null && s.cell_type == null) {
    const v = String(s.sense).trim();
    s = groups.channels.some(c => c.key === v.toLowerCase()) ? { ...s, channel: v } : { ...s, cell_type: v };
  }
  const channel = String(s?.channel ?? '').trim().toLowerCase();
  if (channel) {
    if (groups.channels.some(c => c.key === channel)) return { channel };
    warnings.push(`unknown channel "${channel}" ignored`);
    return null;
  }
  const type = String(s?.cell_type ?? s?.cellType ?? '').trim();
  const ids = Array.isArray(s?.neurons) ? s.neurons : [];
  const roots = Array.isArray(s?.root_ids ?? s?.rootIds) ? (s.root_ids ?? s.rootIds) : [];
  if ((type || ids.length || roots.length) && !neurons) {
    warnings.push('direct neuron activation is not available here; only senses (channels) are');
    return null;
  }
  if (type) {
    const t = findCellType(neurons, type);
    if (!t) {
      warnings.push(`unknown cell type "${type}" ignored (use FlyWire names such as "DNp01" or "PAM08"; find_neurons searches them)`);
      return null;
    }
    if (sensoryOnly && !sensoryCatalogue(neurons).byName.has(t.lower)) {
      warnings.push(`${t.name} is not a sensory neuron type, so it was ignored: the fly can only be reached through its senses`);
      return null;
    }
    return { cell_type: t.name };
  }
  if (sensoryOnly && (ids.length || roots.length)) {
    warnings.push('listed neurons ignored: only senses and sensory neuron types are allowed here');
    return null;
  }
  if (ids.length || roots.length) {
    const n = neurons.meta.n, set = new Set();
    let bad = 0;
    for (const v of ids) { const i = Number(v); if (Number.isInteger(i) && i >= 0 && i < n) set.add(i); else bad++; }
    for (const r of roots) { const i = rootIndex(neurons, r); if (i >= 0) set.add(i); else bad++; }
    if (bad) warnings.push(`${bad} unknown neuron id${bad === 1 ? '' : 's'} ignored (root ids must be strings)`);
    let list = [...set].sort((a, b) => a - b);
    if (list.length > LIMITS.maxListed) {
      warnings.push(`only the first ${LIMITS.maxListed} listed neurons are used`);
      list = list.slice(0, LIMITS.maxListed);
    }
    return list.length ? { neurons: list } : null;
  }
  warnings.push('a stimulus with no channel, cell_type or neurons was ignored');
  return null;
}

const targetName = t => t.channel || t.cell_type || `${t.neurons.length} neuron${t.neurons.length === 1 ? '' : 's'}`;

// Validates and normalises a program. Returns { program, warnings } or throws with a readable message.
// neurons: the neuron table, needed for cell types and neurons. options.sensoryOnly: accept only channels and
// sensory neuron types (the LLM path: the LLM plays the world, so it can reach the fly only through its senses).
export function validateProgram(input, groups, neurons = null, { sensoryOnly = false } = {}) {
  const warnings = [];
  if (!input || typeof input !== 'object') throw new Error('stimulus program must be an object');
  const list = Array.isArray(input.stimuli) ? input.stimuli : [];
  const stimuli = [];
  for (const s of list.slice(0, LIMITS.maxStimuli)) {
    const target = parseTarget(s, groups, neurons, warnings, sensoryOnly);
    if (!target) continue;
    const name = targetName(target);
    let rate = Number(s.rate_hz ?? s.rateHz ?? 150);
    if (!Number.isFinite(rate) || rate <= 0) { warnings.push(`${name}: rate ${s.rate_hz} ignored`); continue; }
    if (rate > LIMITS.maxRateHz) { warnings.push(`${name}: rate clamped to ${LIMITS.maxRateHz} Hz`); rate = LIMITS.maxRateHz; }
    let onset = Math.max(0, Number(s.onset_ms ?? s.onsetMs ?? 0) || 0);
    let dur = Number(s.duration_ms ?? s.durationMs ?? 500);
    if (!Number.isFinite(dur) || dur <= 0) dur = 500;
    onset = Math.min(onset, LIMITS.maxDurationMs - LIMITS.minTailMs - 10);
    dur = Math.min(dur, LIMITS.maxDurationMs - LIMITS.minTailMs - onset);
    stimuli.push({ ...target, rate_hz: Math.round(rate), onset_ms: Math.round(onset), duration_ms: Math.round(dur) });
  }
  if (list.length > LIMITS.maxStimuli) warnings.push(`only the first ${LIMITS.maxStimuli} stimuli are used`);
  const lastEnd = stimuli.reduce((m, s) => Math.max(m, s.onset_ms + s.duration_ms), 0);
  // Always leave a quiet tail after the last stimulus so self-sustaining (runaway) activity can be detected.
  let duration = Number(input.duration_ms ?? input.durationMs ?? 0) || 0;
  duration = Math.max(duration, lastEnd + LIMITS.minTailMs, stimuli.length ? 0 : 300);
  duration = Math.min(Math.round(duration), LIMITS.maxDurationMs);
  return {
    program: { stimuli, duration_ms: duration, ...(input.rationale ? { rationale: String(input.rationale).slice(0, 500) } : {}) },
    warnings,
  };
}

// What a validated stimulus drives: { key, label, kind: 'sense' | 'direct', about, idx }.
export function resolveStimulus(s, groups, neurons = null) {
  if (s.channel) {
    const c = groups.channels.find(x => x.key === s.channel);
    if (!c) throw new Error(`unknown channel "${s.channel}"`);
    return { key: c.key, label: c.label, kind: 'sense', about: c.about, idx: c.idx };
  }
  if (!neurons) throw new Error('direct neuron activation needs the neuron table');
  const senses = sensoryCatalogue(neurons).byName;
  if (s.cell_type) {
    const t = findCellType(neurons, s.cell_type);
    if (!t) throw new Error(`unknown cell type "${s.cell_type}"`);
    const sense = senses.get(t.lower);
    const name = t.idx.length === 1 ? t.name : `${t.name} ×${t.idx.length}`;
    const short = sense ? shortSense(sense) : '';
    return {
      key: `type:${t.name}`, label: short ? `${short} (${name})` : name,
      kind: sense ? 'sense' : 'direct', about: sense ? `${sense.modality}: ${describeSense(sense)}` : '', idx: t.idx,
    };
  }
  const idx = s.neurons;
  const types = [...new Set(idx.map(i => cellTypeOf(neurons, i) || 'unnamed'))];
  const label = idx.length === 1 ? `${types[0]} #${idx[0]}` : types.length === 1 ? `${types[0]} ×${idx.length}` : `${idx.length} chosen neurons`;
  const sensory = types.every(t => senses.has(t.toLowerCase()));
  return { key: `neurons:${idx.join(',')}`, label, kind: sensory ? 'sense' : 'direct', about: '', idx };
}

// Engine form of a validated program.
export function toEngineStimuli(program, groups, neurons = null) {
  return program.stimuli.map(s => ({ idx: resolveStimulus(s, groups, neurons).idx, rateHz: s.rate_hz, onsetMs: s.onset_ms, durationMs: s.duration_ms }));
}
