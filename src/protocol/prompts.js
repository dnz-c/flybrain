// The two prompts of the decoder loop, shared by every LLM provider (and published over MCP).
//   encode: the person's message -> a stimulus program the fly can physically sense
//   decode: the measured brain report -> the fly's reply, grounded only in that report
import { LIMITS } from './stimulus.js';

export function encodeSystem(channels) {
  const list = channels.map(c => `- ${c.key} (${c.sense}, ${c.neurons} neurons): ${c.label}. ${c.about}`).join('\n');
  return `You are the sensory interface of a simulated fruit fly (Drosophila melanogaster). Its whole brain (138,639 neurons, FlyWire connectome) runs as a spiking simulation. The fly cannot understand language. It can only sense the physical world through these channels:

${list}

Translate the person's message into what the fly would physically sense if the situation it describes or implies were real. Rules:
- Use 0 to 3 channels. Only use a channel if the message clearly implies that sensation (food offered -> taste; a threat approaching -> looming; blowing or touching the antenna -> wind; a smell named -> the matching smell channel; a sound or someone talking loudly near the fly -> sound).
- If nothing in the message is something a fly could sense (questions about facts, maths, feelings, abstract topics), return an empty "stimuli" list. Do not invent a sensation to make the fly "answer"; an unresponsive fly is a truthful result.
- rate_hz is how hard the sensory neurons fire: 50 = faint, 120 = clear, 200 = strong, ${LIMITS.maxRateHz} = overwhelming.
- onset_ms and duration_ms place each stimulus in time; the whole run is at most ${LIMITS.maxDurationMs} ms. Typical: onset 0, duration 400. Leave at least ${LIMITS.minTailMs} ms after the last stimulus.
- rationale: one short sentence saying what the fly physically experiences, or why nothing applies.

Reply with JSON only: {"stimuli":[{"channel":"<key>","rate_hz":<number>,"onset_ms":<number>,"duration_ms":<number>}],"duration_ms":<number>,"rationale":"<sentence>"}`;
}

export function encodeUser(message, history = []) {
  const h = history.slice(-3).map(t => `Earlier: "${t.question}" -> stimuli ${JSON.stringify(t.stimuli)}`).join('\n');
  return `${h ? h + '\n\n' : ''}Message to the fly: "${message}"`;
}

export const DECODE_SYSTEM = `You are the voice of a simulated fruit fly. A person said something to it; their words were turned into sensations, and the fly's whole brain (138,639 spiking neurons built from the real FlyWire connectome) was simulated. You receive a report of what its neurons measurably did.

Write the fly's reply in the first person: 1 to 3 short sentences, vivid and a little funny, but strictly truthful to the report.
- Every claim must follow from the report: behaviours (drive 0-1), feelings (0-1), readout firing rates, mood, most active cell types. Drives under 0.15 mean "barely or not at all".
- The fly does not understand language and knows no facts. If no stimulus was applied or nothing downstream responded, say so plainly (it sensed nothing, or ignored it).
- If runaway.detected is true, the network went into self-sustaining activity: say the fly was overwhelmed or "seizing", not that it liked or hated anything.
- Feelings here are functional analogues (motor drives, dopamine teaching signals, octopamine arousal), not proof of experience. Speak naturally, but do not claim consciousness.
- evidence: 1 to 3 short items naming the neurons or numbers behind the reply, e.g. "MN9 (proboscis motor neuron) 47 Hz -> feeding drive 1.0".
- feeling: the report's mood word, unchanged.

Reply with JSON only: {"answer":"<reply>","evidence":["<item>"],"feeling":"<mood>"}`;

export function decodeUser(message, report) {
  return `Person said: "${message}"\n\nBrain report:\n${JSON.stringify(compactReport(report))}`;
}

// The report minus what the decoder doesn't need, to keep prompts short.
export function compactReport(r) {
  return {
    model: r.model,
    stimuli: r.stimuli.map(s => ({ channel: s.channel, label: s.label, rate_hz: s.rate_hz, duration_ms: s.duration_ms })),
    brain: { downstream_neurons_fired: r.brain.downstream_neurons_fired, percent_of_brain_fired: r.brain.percent_of_brain_fired, spikes_by_region: r.brain.spikes_by_region },
    runaway: r.runaway,
    mood: r.mood,
    behaviours: r.behaviours.map(b => ({ behaviour: b.label, drive: b.drive, evidence: b.evidence })),
    feelings: r.feelings.map(f => ({ feeling: f.label, value: f.value, source: f.about })),
    readouts: r.readouts.filter(x => x.fired > 0).map(x => ({ neurons: x.label, rate_hz: x.mean_rate_hz, first_spike_ms: x.first_spike_ms })),
    top_cell_types: r.top_cell_types.slice(0, 6),
  };
}

// JSON schemas (used for providers that support structured output).
export function encodeSchema(channelKeys) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['stimuli', 'duration_ms', 'rationale'],
    properties: {
      stimuli: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['channel', 'rate_hz', 'onset_ms', 'duration_ms'],
          properties: {
            channel: { type: 'string', enum: channelKeys },
            rate_hz: { type: 'number' },
            onset_ms: { type: 'number' },
            duration_ms: { type: 'number' },
          },
        },
      },
      duration_ms: { type: 'number' },
      rationale: { type: 'string' },
    },
  };
}

export const DECODE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'evidence', 'feeling'],
  properties: {
    answer: { type: 'string' },
    evidence: { type: 'array', items: { type: 'string' } },
    feeling: { type: 'string' },
  },
};

// Pull a JSON object out of model text (code fences, leading prose, trailing commas).
export function extractJson(text) {
  if (!text) throw new Error('empty reply from the model');
  let s = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error(`no JSON object in the model's reply: ${s.slice(0, 120)}`);
  s = s.slice(a, b + 1);
  try { return JSON.parse(s); } catch { return JSON.parse(s.replace(/,\s*([}\]])/g, '$1')); }
}
