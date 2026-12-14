// A run's spikes as they stream in, indexed for replay: per 1 ms frame, plus per-row spike lists for the
// raster and per-frame counts for the live meters.
import { BEHAVIOURS, FEELINGS, RATE_FLOOR } from '../protocol/report.js';
import { resolveStimulus } from '../protocol/stimulus.js';

const WINDOW_MS = 50; // live meters average over the last 50 ms of simulated time

export class Recording {
  // program: validated program; groups: groups.json; model: model key; n: neuron count; neurons: the neuron table
  constructor({ program, groups, model, n, neurons = null, source = 'local', title = '' }) {
    this.program = program;
    this.groups = groups;
    this.model = model;
    this.source = source;
    this.title = title;
    this.durationMs = program.duration_ms;
    this.frames = 0;            // frames received so far
    this.complete = false;
    this.offsets = new Uint32Array(this.durationMs + 2);
    this.spikes = new Int32Array(1 << 16);
    this.nSpikes = 0;
    this.report = null;
    this.counts = null;

    // Rows: stimulated senses and directly activated neurons first (magenta), then readout groups (green).
    const seen = new Set();
    this.rows = [];
    for (const s of program.stimuli) {
      const t = resolveStimulus(s, groups, neurons);
      if (seen.has(t.key)) continue;
      seen.add(t.key);
      this.rows.push({ key: t.key, label: t.label, kind: 'stim', direct: t.kind === 'direct', idx: t.idx, ticks: [] });
    }
    for (const r of groups.readouts) this.rows.push({ key: r.key, label: r.label, kind: 'readout', idx: r.idx, ticks: [] });
    this.stimulated = new Uint8Array(n);
    this.stimIdx = [];
    for (const row of this.rows) if (row.kind === 'stim') for (const i of row.idx) if (!this.stimulated[i]) { this.stimulated[i] = 1; this.stimIdx.push(i); }

    this.memb = new Map(); // neuron -> [row, localIndex, row, localIndex, ...]
    this.rows.forEach((row, ri) => row.idx.forEach((i, li) => {
      const l = this.memb.get(i);
      if (l) l.push(ri, li); else this.memb.set(i, [ri, li]);
    }));
    const F = this.durationMs + 1;
    this.rowFrame = this.rows.map(() => new Uint16Array(F)); // spikes per row per frame
    this.downFrame = new Uint32Array(F);                    // non-stimulated spikes per frame

    const cal = groups.calibration?.[model] || {};
    this.ref = new Map(groups.readouts.map(r => [r.key, Math.max(RATE_FLOOR, cal.ref?.[r.key] || 0)]));
    this.activityRef = cal.downstreamSpikesPerS || 1e5;
  }

  // Frames [fromFrame, fromFrame + offsets.length - 1) with absolute spike offsets.
  ingest({ fromFrame, offsets, spikes }) {
    if (fromFrame !== this.frames) return; // out of order (shouldn't happen)
    const need = this.nSpikes + spikes.length;
    if (need > this.spikes.length) {
      let len = this.spikes.length;
      while (len < need) len *= 2;
      const b = new Int32Array(len); b.set(this.spikes.subarray(0, this.nSpikes)); this.spikes = b;
    }
    const base = offsets[0];
    const nf = offsets.length - 1;
    for (let k = 0; k < nf; k++) {
      const f = fromFrame + k;
      if (f > this.durationMs) break;
      this.offsets[f] = this.nSpikes + (offsets[k] - base);
      for (let s = offsets[k] - base, e = offsets[k + 1] - base; s < e; s++) {
        const i = spikes[s];
        this.spikes[this.nSpikes + s] = i;
        if (!this.stimulated[i]) this.downFrame[f]++;
        const m = this.memb.get(i);
        if (m) for (let q = 0; q < m.length; q += 2) { this.rows[m[q]].ticks.push(f, m[q + 1]); this.rowFrame[m[q]][f]++; }
      }
    }
    this.nSpikes += spikes.length;
    this.frames = Math.min(this.durationMs, fromFrame + nf);
    this.offsets[this.frames] = this.nSpikes;
  }

  finish({ report, counts }) {
    this.report = report;
    this.counts = counts;
    this.complete = true;
  }

  frameRange(f) { return [this.offsets[f], this.offsets[f + 1]]; }

  // Live drives over the 50 ms before time t (ms): readouts, behaviours, feelings.
  liveState(t) {
    const f1 = Math.min(this.frames, Math.floor(t)), f0 = Math.max(0, f1 - WINDOW_MS);
    const win = Math.max(1, f1 - f0) / 1000;
    const drive = new Map();
    this.rows.forEach((row, ri) => {
      if (row.kind !== 'readout') return;
      let s = 0;
      const rf = this.rowFrame[ri];
      for (let f = f0; f < f1; f++) s += rf[f];
      const rate = s / row.idx.length / win;
      drive.set(row.key, { rate, drive: Math.min(1, rate / this.ref.get(row.key)) });
    });
    let down = 0;
    for (let f = f0; f < f1; f++) down += this.downFrame[f];
    const activity = Math.min(1, down / win / this.activityRef);
    const d = keys => Math.max(0, ...keys.map(k => drive.get(k)?.drive ?? 0));
    return {
      readouts: [...drive].map(([key, v]) => ({ key, value: v.drive })),
      behaviours: BEHAVIOURS.map(b => ({ key: b.key, label: b.label, value: d(b.from) })),
      feelings: FEELINGS.map(x => ({ key: x.key, label: x.label, value: x.key === 'arousal' ? Math.max(d(x.from), 0.6 * activity) : d(x.from) })),
      activity,
    };
  }
}
