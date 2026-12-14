// Simulation thread for the local server: holds the connectome and runs one job at a time.
import { parentPort } from 'node:worker_threads';
import { loadConnectome, loadNeurons, loadGroups } from '../src/sim/load-node.js';
import { createContext, runJob } from '../src/sim/runner.js';

const { conn } = loadConnectome();
const ctx = createContext({ conn, neurons: loadNeurons(), groups: loadGroups() });
parentPort.postMessage({ type: 'ready' });

parentPort.on('message', async job => {
  try {
    const out = await runJob(ctx, job);
    const { frameOffsets, spikes, frames } = out.result;
    parentPort.postMessage({
      type: 'done', id: job.id, model: out.model, seed: out.seed, program: out.program, warnings: out.warnings,
      report: out.report, computeMs: out.computeMs, frames, frameOffsets, spikes,
    }, [frameOffsets.buffer, spikes.buffer]);
  } catch (e) {
    parentPort.postMessage({ type: 'error', id: job.id, message: e.message });
  }
});
