// Reference implementation: the straightforward exact stepper (visits every non-resting neuron every step).
// The production engine in src/sim/lif.js must produce the same spikes. Kept only for tests.
// Leaky integrate-and-fire model of the whole fly brain, after Shiu et al. 2024 (Nature),
// github.com/philshiu/Drosophila_brain_model model.py. Pure module: runs in a browser Worker or in Node.
//
//   dv/dt = (v0 - v + g) / t_mbr   (unless refractory)
//   dg/dt = -g / tau               (unless refractory)
//   spike when v > v_th  ->  v = v_rst, g = 0, refractory for t_rfc
//   presynaptic spike    ->  g_post += w * w_syn after t_dly
//   Poisson input        ->  v += f_poi * w_syn (always spikes); driven neurons get no refractory period
//
// Optional extension (off in the original model): spike-frequency adaptation, a current a that jumps by
// `da` mV at each spike and decays with `taua`:  dv/dt = (v0 - v + g - a) / t_mbr,  da/dt = -a / taua.
//
// Optional extension (off in the original model): short-term synaptic depression (Tsodyks-Markram style,
// per presynaptic neuron). Each spike transmits w * w_syn * x and uses a fraction U of the resource x, which
// recovers toward 1 with time constant trec. U = 0 reproduces Shiu et al. exactly.
//
// Integrated exactly over each dt (Brian2's "linear" method). Step order follows Brian2's schedule:
// state update -> threshold -> synapses (delayed spikes, Poisson input) -> reset.
// Only neurons away from rest are visited (active set), so quiet parts of the brain cost nothing.

export const PARAMS = Object.freeze({
  v0: -52, vrst: -52, vth: -45, // mV
  tmbr: 20, tau: 5, trfc: 2.2, tdly: 1.8, // ms
  wsyn: 0.275, // mV per synapse
  fpoi: 250, // Poisson weight = fpoi * wsyn = 68.75 mV
  dt: 0.1, // ms
  da: 0, taua: 100, // adaptation (mV per spike, ms); da = 0 reproduces Shiu et al. exactly
  U: 0, trec: 100, // synaptic depression (fraction used per spike, recovery ms); U = 0 reproduces Shiu et al.
});

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EPS = 1e-3; // mV: below this in both |v - v0| and |g|, a neuron is treated as at rest

export class Brain {
  constructor(conn, params = {}) {
    this.conn = conn;
    const n = conn.n;
    this.n = n;
    this.u = new Float32Array(n); // v - v0
    this.g = new Float32Array(n);
    this.a = new Float32Array(n); // adaptation (mV)
    this.x = new Float32Array(n); // synaptic resource left after the last spike
    this.lastSpike = new Int32Array(n);
    this.depresses = new Uint8Array(n).fill(1); // which neurons' output synapses depress (when U > 0)
    this.adapts = new Uint8Array(n).fill(1); // which neurons adapt (when da > 0)
    this.refUntil = new Int32Array(n); // first step at which the neuron is no longer refractory
    this.rfcSteps = new Int32Array(n);
    this.isActive = new Uint8Array(n);
    this.active = new Int32Array(n);
    this.nActive = 0;
    this.baseMult = new Float32Array(n).fill(1); // per presynaptic neuron: -1 flips its sign (model variants)
    this.mult = new Float32Array(n); // baseMult for this run, 0 for silenced neurons
    this.counts = new Uint32Array(n);
    this.setParams(params);
  }

  // Model variant: params plus optional per-neuron sign flips (Uint8Array, 1 = flip) and depression mask.
  setModel({ params = {}, signFlip = null, depresses = null, adapts = null } = {}) {
    this.setParams(params);
    for (let i = 0; i < this.n; i++) this.baseMult[i] = signFlip && signFlip[i] ? -1 : 1;
    if (depresses) this.depresses.set(depresses); else this.depresses.fill(1);
    if (adapts) this.adapts.set(adapts); else this.adapts.fill(1);
    return this;
  }

  setParams(params) {
    this.p = { ...PARAMS, ...params };
    const P = this.p;
    this.delaySteps = Math.round(P.tdly / P.dt);
    this.ring = Array.from({ length: this.delaySteps + 1 }, () => ({ buf: new Int32Array(1024), sc: new Float32Array(1024), len: 0 }));
    this.ag = Math.exp(-P.dt / P.tau);
    this.am = Math.exp(-P.dt / P.tmbr);
    this.bg = (P.tau / (P.tau - P.tmbr)) * (this.ag - this.am);
    this.uth = P.vth - P.v0;
    this.urst = P.vrst - P.v0;
    this.wpoi = P.fpoi * P.wsyn;
    this.aa = Math.exp(-P.dt / P.taua);
    this.ba = (P.taua / (P.taua - P.tmbr)) * (this.aa - this.am);
  }

  // opts: { stimuli: [{ idx, rateHz, onsetMs, durationMs }], durationMs, seed, silence: number[] }
  start(opts) {
    const P = this.p, n = this.n;
    this.u.fill(0); this.g.fill(0); this.a.fill(0); this.x.fill(1); this.lastSpike.fill(-1e9); this.refUntil.fill(0); this.isActive.fill(0); this.nActive = 0;
    this.counts.fill(0); this.mult.set(this.baseMult);
    for (const r of this.ring) r.len = 0;
    const rfc = Math.round(P.trfc / P.dt);
    this.rfcSteps.fill(rfc);
    this.rng = mulberry32(opts.seed ?? 1);
    this.totalSteps = Math.round((opts.durationMs ?? 1000) / P.dt);
    this.step = 0;
    this.stim = (opts.stimuli || []).filter(s => s.rateHz > 0 && s.idx?.length).map(s => ({
      idx: Int32Array.from(s.idx),
      prob: (s.rateHz * P.dt) / 1000,
      from: Math.round((s.onsetMs ?? 0) / P.dt),
      to: Math.round(((s.onsetMs ?? 0) + (s.durationMs ?? opts.durationMs ?? 1000)) / P.dt),
    }));
    for (const s of this.stim) for (const i of s.idx) { this.rfcSteps[i] = 0; this.activate(i); }
    for (const i of opts.silence || []) if (i >= 0 && i < n) this.mult[i] = 0; // Shiu et al.: zero its output synapses
    this.spikes = new Int32Array(4096); this.nSpikes = 0;
    this.stepOffsets = []; // spike index where each frame starts
    this.frameSteps = Math.round(1 / P.dt); // 1 ms frames
    return this;
  }

  activate(i) {
    if (!this.isActive[i]) { this.isActive[i] = 1; this.active[this.nActive++] = i; }
  }

  pushSpike(i) {
    if (this.nSpikes === this.spikes.length) { const b = new Int32Array(this.spikes.length * 2); b.set(this.spikes); this.spikes = b; }
    this.spikes[this.nSpikes++] = i;
  }

  get done() { return this.step >= this.totalSteps; }

  // Advance up to `steps` time steps. Returns the number taken.
  advance(steps) {
    const { u, g, a, refUntil, rfcSteps, isActive, active, counts, mult, ring } = this;
    const { offsets, targets, weights } = this.conn;
    const { ag, am, bg, aa, ba, uth, urst, wpoi } = this;
    const wsyn = this.p.wsyn, da = this.p.da, U = this.p.U, xrec = this.p.dt / this.p.trec;
    const { x, lastSpike, depresses, adapts } = this;
    const D = ring.length;
    const end = Math.min(this.totalSteps, this.step + steps);
    const rng = this.rng;
    let t = this.step;
    for (; t < end; t++) {
      if (t % this.frameSteps === 0) this.stepOffsets.push(this.nSpikes);
      const out = ring[t % D];
      out.len = 0;
      // 1. state update + 2. threshold, over the active set (compacting it as neurons return to rest)
      let w = 0;
      const nA = this.nActive;
      for (let k = 0; k < nA; k++) {
        const i = active[k];
        const ai = a[i];
        if (t >= refUntil[i]) {
          const gi = g[i];
          const ui = u[i] * am + gi * bg - ai * ba;
          const gn = gi * ag;
          u[i] = ui; g[i] = gn; a[i] = ai * aa;
          if (ui > uth) {
            if (out.len === out.buf.length) {
              const b = new Int32Array(out.buf.length * 2); b.set(out.buf); out.buf = b;
              const c = new Float32Array(out.sc.length * 2); c.set(out.sc); out.sc = c;
            }
            out.buf[out.len++] = i;
          } else if (ui < EPS && ui > -EPS && gn < EPS && gn > -EPS && ai < EPS && rfcSteps[i] !== 0) {
            u[i] = 0; g[i] = 0; a[i] = 0; isActive[i] = 0;
            continue;
          }
        } else a[i] = ai * aa;
        active[w++] = i;
      }
      this.nActive = w;
      // 3a. deliver spikes emitted delaySteps ago
      if (t >= D - 1) {
        const src = ring[(t + 1) % D];
        const buf = src.buf, sc = src.sc;
        for (let k = 0, L = src.len; k < L; k++) {
          const pre = buf[k];
          const mp = mult[pre];
          if (mp === 0) continue;
          const ws = wsyn * sc[k] * mp;
          for (let e = offsets[pre], e1 = offsets[pre + 1]; e < e1; e++) {
            const post = targets[e];
            g[post] += weights[e] * ws;
            if (!isActive[post]) { isActive[post] = 1; active[this.nActive++] = post; }
          }
        }
      }
      // 3b. Poisson input
      for (const s of this.stim) {
        if (t < s.from || t >= s.to) continue;
        const idx = s.idx, pr = s.prob;
        for (let k = 0; k < idx.length; k++) if (rng() < pr) u[idx[k]] += wpoi;
      }
      // 4. reset the neurons that spiked this step
      for (let k = 0; k < out.len; k++) {
        const i = out.buf[k];
        if (U > 0 && depresses[i]) {
          const xi = 1 - (1 - x[i]) * Math.exp((lastSpike[i] - t) * xrec);
          out.sc[k] = xi; x[i] = xi * (1 - U); lastSpike[i] = t;
        } else out.sc[k] = 1;
        u[i] = urst; g[i] = 0; if (adapts[i]) a[i] += da; refUntil[i] = t + (rfcSteps[i] || 1);
        counts[i]++;
        this.pushSpike(i);
      }
    }
    const taken = t - this.step;
    this.step = t;
    if (taken > 0 && this.done) this.stepOffsets.push(this.nSpikes);
    return taken;
  }

  // Run to completion (Node / tests). onChunk(brain) fires every chunkMs of simulated time.
  runAll(opts, chunkMs = 50, onChunk) {
    this.start(opts);
    const chunk = Math.round(chunkMs / this.p.dt);
    while (!this.done) { this.advance(chunk); onChunk?.(this); }
    return this.result();
  }

  result() {
    const frames = this.stepOffsets.length - 1;
    return {
      durationMs: (this.step * this.p.dt),
      frameMs: this.frameSteps * this.p.dt,
      frames,
      frameOffsets: Uint32Array.from(this.stepOffsets),
      spikes: this.spikes.slice(0, this.nSpikes),
      counts: this.counts.slice(),
    };
  }
}
