// Stimulus programs: what an LLM (or a person, or an MCP client) asks the fly to sense.
//   { stimuli: [{ channel, rate_hz, onset_ms, duration_ms }], duration_ms, rationale? }

export const LIMITS = Object.freeze({ maxRateHz: 300, maxDurationMs: 2000, minTailMs: 150, maxStimuli: 6 });

export function channelList(groups) {
  return groups.channels.map(c => ({ key: c.key, label: c.label, sense: c.sense, about: c.about, neurons: c.idx.length }));
}

// Validates and normalises a program. Returns { program, warnings } or throws with a readable message.
export function validateProgram(input, groups) {
  const warnings = [];
  if (!input || typeof input !== 'object') throw new Error('stimulus program must be an object');
  const known = new Map(groups.channels.map(c => [c.key, c]));
  const list = Array.isArray(input.stimuli) ? input.stimuli : [];
  const stimuli = [];
  for (const s of list.slice(0, LIMITS.maxStimuli)) {
    const key = String(s?.channel ?? '').trim().toLowerCase();
    if (!known.has(key)) { warnings.push(`unknown channel "${key}" ignored`); continue; }
    let rate = Number(s.rate_hz ?? s.rateHz ?? 150);
    if (!Number.isFinite(rate) || rate <= 0) { warnings.push(`${key}: rate ${s.rate_hz} ignored`); continue; }
    if (rate > LIMITS.maxRateHz) { warnings.push(`${key}: rate clamped to ${LIMITS.maxRateHz} Hz`); rate = LIMITS.maxRateHz; }
    let onset = Math.max(0, Number(s.onset_ms ?? s.onsetMs ?? 0) || 0);
    let dur = Number(s.duration_ms ?? s.durationMs ?? 500);
    if (!Number.isFinite(dur) || dur <= 0) dur = 500;
    onset = Math.min(onset, LIMITS.maxDurationMs - LIMITS.minTailMs - 10);
    dur = Math.min(dur, LIMITS.maxDurationMs - LIMITS.minTailMs - onset);
    stimuli.push({ channel: key, rate_hz: Math.round(rate), onset_ms: Math.round(onset), duration_ms: Math.round(dur) });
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

// Engine form of a validated program.
export function toEngineStimuli(program, groups) {
  const byKey = new Map(groups.channels.map(c => [c.key, c]));
  return program.stimuli.map(s => ({ idx: byKey.get(s.channel).idx, rateHz: s.rate_hz, onsetMs: s.onset_ms, durationMs: s.duration_ms }));
}
