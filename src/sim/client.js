// Main-thread handle on the simulation worker.
import { viewNeurons } from './neurons.js';

export class SimClient extends EventTarget {
  constructor() {
    super();
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = e => this.onMessage(e.data);
    this.worker.onerror = e => this.failed(e.message || 'the simulation worker crashed');
    this.worker.onmessageerror = () => this.failed('a message from the simulation worker could not be read');
    this.nextId = 1;
    this.pending = new Map();
    this.ready = false;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  // The worker failed outside a run's own error handling: fail the runs waiting on it instead of leaving them
  // (and the replay) waiting forever. Before the brain is ready, this is a loading error.
  failed(message) {
    if (!this.pending.size) { this.emit('error', { id: 0, message }); return; }
    const err = new Error(`The simulation stopped: ${message}`);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  load(base) { this.worker.postMessage({ type: 'load', base }); }

  onMessage(m) {
    if (m.type === 'progress') this.emit('progress', m);
    else if (m.type === 'neurons') {
      this.neurons = { meta: m.meta, ...viewNeurons(m.meta, m.buffer), rootIds: m.rootIds };
      this.groups = m.groups;
      this.emit('neurons', this.neurons);
    } else if (m.type === 'ready') { this.ready = true; this.emit('ready', m); }
    else if (m.type === 'frames') this.pending.get(m.id)?.onFrames?.(m);
    else if (m.type === 'done') {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      p?.resolve(m);
    } else if (m.type === 'error') {
      const p = this.pending.get(m.id);
      if (p) { this.pending.delete(m.id); p.reject(new Error(m.message)); } else this.emit('error', m);
    }
  }

  // Starts a run; a newer run cancels any run still computing. onFrames gets streamed 1 ms frames.
  run({ program, model, seed, silence }, onFrames) {
    for (const [id, p] of this.pending) { p.reject(Object.assign(new Error('superseded by a newer run'), { superseded: true })); this.pending.delete(id); }
    const id = this.nextId++;
    return {
      id,
      done: new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject, onFrames });
        this.worker.postMessage({ type: 'run', id, program, model, seed, silence });
      }),
    };
  }
}
