// Runs one stimulus program on a loaded brain and builds the report. Shared by the browser Web Worker
// and the local server's worker_thread. Streams finished 1 ms frames while it computes.
import { Brain } from './lif.js';
import { MODELS, DEFAULT_MODEL, modelSetup } from './models.js';
import { validateProgram, toEngineStimuli } from '../protocol/stimulus.js';
import { buildReport } from '../protocol/report.js';

const CHUNK_MS = 10;
const now = () => (globalThis.performance ? performance.now() : Date.now());

export function createContext({ conn, neurons, groups }) {
  return { brain: new Brain(conn), neurons, groups, modelKey: null };
}

// ctx: from createContext. job: { program, model, seed, silence }.
// hooks: onFrames({fromFrame, offsets, spikes}), pause() -> Promise (yield between chunks), cancelled() -> bool
export async function runJob(ctx, job, hooks = {}) {
  const model = MODELS[job.model] ? job.model : DEFAULT_MODEL;
  const { program, warnings } = validateProgram(job.program, ctx.groups, ctx.neurons);
  if (ctx.modelKey !== model) { ctx.brain.setModel(modelSetup(model, ctx.neurons)); ctx.modelKey = model; }
  const seed = Number.isInteger(job.seed) ? job.seed : 1;
  const b = ctx.brain;
  b.start({ stimuli: toEngineStimuli(program, ctx.groups, ctx.neurons), durationMs: program.duration_ms, seed, silence: job.silence });

  const steps = Math.round(CHUNK_MS / b.p.dt);
  let sent = 0, busy = 0;
  while (!b.done) {
    const t = now();
    b.advance(steps);
    busy += now() - t;
    if (hooks.onFrames) {
      const doneFrames = Math.floor(b.step / b.frameSteps);
      const off = b.stepOffsets;
      if (doneFrames > sent) {
        const offsets = new Uint32Array(doneFrames - sent + 1);
        for (let k = sent; k <= doneFrames; k++) offsets[k - sent] = k < off.length ? off[k] : b.nSpikes;
        hooks.onFrames({ fromFrame: sent, offsets, spikes: b.spikes.slice(offsets[0], offsets[offsets.length - 1]) });
        sent = doneFrames;
      }
    }
    if (hooks.cancelled?.()) return null;
    if (hooks.pause) {
      await hooks.pause();
      if (hooks.cancelled?.()) return null; // a newer run has taken over the brain meanwhile
    }
  }
  const result = b.result();
  const report = buildReport({ result, program, groups: ctx.groups, neurons: ctx.neurons, modelKey: model, calibration: ctx.groups.calibration, warnings });
  return { model, seed, program, warnings, result, report, computeMs: Math.round(busy) };
}
