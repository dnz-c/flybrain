// Leaky integrate-and-fire model of the whole fly brain, after Shiu et al. 2024 (Nature),
// github.com/philshiu/Drosophila_brain_model model.py. Pure module: runs in a browser Worker or in Node.
//
//   dv/dt = (v0 - v + g - a) / t_mbr   (unless refractory)
//   dg/dt = -g / tau                   (unless refractory)
//   spike when v > v_th  ->  v = v_rst, g = 0, refractory for t_rfc
//   presynaptic spike    ->  g_post += w * w_syn * x_pre after t_dly
//   Poisson input        ->  v += f_poi * w_syn (always spikes); driven neurons get no refractory period
//
// Two optional extensions, both off in the original model (see models.js):
//   adaptation  a: jumps by `da` mV at each spike, decays with `taua`           (da = 0: off)
//   depression  x: each spike transmits a fraction x of the weight and uses U*x;
//                  x recovers to 1 with `trec` (per presynaptic neuron)        (U = 0: off)
//
// Exact integration (Brian2's "linear" method); step order follows Brian2's schedule:
// state update -> threshold -> synapses (delayed spikes, Poisson input) -> reset.
//
// Speed: between inputs the equations have a closed form, and v - v0 can never exceed
// max(u,0) + KMAX * max(g,0) (KMAX = peak of the synaptic kernel; adaptation only lowers v).
// A neuron that cannot reach threshold is left "lazy": it isn't stepped, and its state is caught up
// exactly when its next input arrives. Only neurons that could fire ("hot"), refractory neurons and
// stimulated neurons are stepped. Results match the plain stepper (test/lif-reference.js).

export const PARAMS = Object.freeze({
  v0: -52, vrst: -52, vth: -45, // mV
  tmbr: 20, tau: 5, trfc: 2.2, tdly: 1.8, // ms
  wsyn: 0.275, // mV per synapse
  fpoi: 250, // Poisson weight = fpoi * wsyn = 68.75 mV
  dt: 0.1, // ms
  da: 0, taua: 100, // adaptation (mV per spike, ms); da = 0 reproduces Shiu et al. exactly
  U: 0, trec: 100, // synaptic depression (fraction used per spike, recovery ms); U = 0 reproduces Shiu et al.
  maxMs: 5000, // longest run the decay tables cover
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

export class Brain {
  constructor(conn, params = {}) {
    this.conn = conn;
    const n = conn.n;
    this.n = n;
    this.u = new Float64Array(n); // v - v0
    this.g = new Float64Array(n);
    this.a = new Float64Array(n); // adaptation (mV)
    this.last = new Int32Array(n); // step of the last state update
    this.x = new Float32Array(n); // synaptic resource left after the last spike
    this.lastSpike = new Int32Array(n);
    this.depresses = new Uint8Array(n).fill(1); // which neurons' output synapses depress (when U > 0)
    this.adapts = new Uint8Array(n).fill(1); // which neurons adapt (when da > 0)
    this.refUntil = new Int32Array(n); // first step at which the neuron is no longer refractory
    this.rfcSteps = new Int32Array(n);
    this.pinned = new Uint8Array(n); // stimulated neurons: always stepped
    this.isHot = new Uint8Array(n);
    this.hot = new Int32Array(n);
    this.nHot = 0;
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
    const cg = P.tau / (P.tau - P.tmbr), ca = P.taua / (P.taua - P.tmbr);
    const K = Math.round(P.maxMs / P.dt) + 2;
    // decay tables indexed by elapsed steps
    this.AM = new Float64Array(K); this.AG = new Float64Array(K); this.AA = new Float64Array(K);
    this.BG = new Float64Array(K); this.BA = new Float64Array(K);
    for (let k = 0; k < K; k++) {
      const am = Math.exp((-k * P.dt) / P.tmbr), ag = Math.exp((-k * P.dt) / P.tau), aa = Math.exp((-k * P.dt) / P.taua);
      this.AM[k] = am; this.AG[k] = ag; this.AA[k] = aa;
      this.BG[k] = cg * (ag - am); this.BA[k] = ca * (aa - am);
    }
    // peak of the g -> u kernel cg * (e^-s/tau - e^-s/tmbr)
    const sPeak = (Math.log(P.tmbr / P.tau) * P.tau * P.tmbr) / (P.tmbr - P.tau);
    this.KMAX = cg * (Math.exp(-sPeak / P.tau) - Math.exp(-sPeak / P.tmbr)) * 1.0001;
    this.uth = P.vth - P.v0;
    this.urst = P.vrst - P.v0;
    this.wpoi = P.fpoi * P.wsyn;
  }

  // opts: { stimuli: [{ idx, rateHz, onsetMs, durationMs }], durationMs, seed, silence: number[] }
  start(opts) {
    const P = this.p, n = this.n;
    this.u.fill(0); this.g.fill(0); this.a.fill(0); this.last.fill(0);
    this.x.fill(1); this.lastSpike.fill(-1e9); this.refUntil.fill(0);
    this.isHot.fill(0); this.pinned.fill(0); this.nHot = 0;
    this.counts.fill(0); this.mult.set(this.baseMult);
    for (const r of this.ring) r.len = 0;
    this.rfcSteps.fill(Math.round(P.trfc / P.dt));
    this.rng = mulberry32(opts.seed ?? 1);
    this.totalSteps = Math.min(Math.round((opts.durationMs ?? 1000) / P.dt), this.AM.length - 2);
    this.step = 0;
    this.stim = (opts.stimuli || []).filter(s => s.rateHz > 0 && s.idx?.length).map(s => ({
      idx: Int32Array.from(s.idx),
      prob: (s.rateHz * P.dt) / 1000,
      from: Math.round((s.onsetMs ?? 0) / P.dt),
      to: Math.round(((s.onsetMs ?? 0) + (s.durationMs ?? opts.durationMs ?? 1000)) / P.dt),
    }));
    for (const s of this.stim) for (const i of s.idx) { this.rfcSteps[i] = 0; this.pinned[i] = 1; this.makeHot(i); }
    for (const i of opts.silence || []) if (i >= 0 && i < n) this.mult[i] = 0; // Shiu et al.: zero its output synapses
    this.spikes = new Int32Array(4096); this.nSpikes = 0;
    this.stepOffsets = []; // spike index where each 1 ms frame starts
    this.frameSteps = Math.round(1 / P.dt);
    return this;
  }

  makeHot(i) {
    if (!this.isHot[i]) { this.isHot[i] = 1; this.hot[this.nHot++] = i; }
  }

  get done() { return this.step >= this.totalSteps; }

  // Advance up to `steps` time steps. Returns the number taken.
  advance(steps) {
    const { u, g, a, last, refUntil, rfcSteps, pinned, isHot, hot, counts, mult, ring, x, lastSpike, depresses, adapts } = this;
    const { offsets, targets, weights } = this.conn;
    const { AM, AG, AA, BG, BA, KMAX, uth, urst, wpoi } = this;
    const am = AM[1], ag = AG[1], aa = AA[1], bg = BG[1], ba = BA[1];
    const P = this.p;
    const wsyn = P.wsyn, da = P.da, U = P.U, xrec = P.dt / P.trec;
    const D = ring.length;
    const end = Math.min(this.totalSteps, this.step + steps);
    const rng = this.rng;
    let t = this.step;
    for (; t < end; t++) {
      if (t % this.frameSteps === 0) this.stepOffsets.push(this.nSpikes);
      const out = ring[t % D];
      out.len = 0;
      // 1. state update + 2. threshold, for hot neurons (dropping those that can no longer fire)
      let w = 0;
      const nH = this.nHot;
      for (let k = 0; k < nH; k++) {
        const i = hot[k];
        const ai = a[i];
        last[i] = t;
        if (t < refUntil[i]) { a[i] = ai * aa; hot[w++] = i; continue; }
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
          hot[w++] = i;
        } else if (pinned[i] || (ui > 0 ? ui : 0) + (gn > 0 ? gn : 0) * KMAX >= uth) {
          hot[w++] = i;
        } else {
          isHot[i] = 0;
        }
      }
      this.nHot = w;
      // 3a. deliver spikes emitted delaySteps ago (catching lazy neurons up first)
      const src = ring[(t + 1) % D];
      const buf = src.buf, sc = src.sc;
      for (let k = 0, L = src.len; k < L; k++) {
        const pre = buf[k];
        const mp = mult[pre];
        if (mp === 0) continue;
        const ws = wsyn * sc[k] * mp;
        for (let e = offsets[pre], e1 = offsets[pre + 1]; e < e1; e++) {
          const post = targets[e];
          if (isHot[post]) { g[post] += weights[e] * ws; continue; }
          const dk = t - last[post];
          let ui = u[post], gi = g[post];
          if (dk > 0) {
            const ai = a[post];
            ui = ui * AM[dk] + gi * BG[dk] - ai * BA[dk];
            gi *= AG[dk];
            a[post] = ai * AA[dk];
            u[post] = ui;
            last[post] = t;
          }
          gi += weights[e] * ws;
          g[post] = gi;
          if ((ui > 0 ? ui : 0) + (gi > 0 ? gi : 0) * KMAX >= uth) { isHot[post] = 1; hot[this.nHot++] = post; }
        }
      }
      // 3b. Poisson input (stimulated neurons are pinned hot, so their state is current)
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
        if (this.nSpikes === this.spikes.length) { const b = new Int32Array(this.spikes.length * 2); b.set(this.spikes); this.spikes = b; }
        this.spikes[this.nSpikes++] = i;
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
      durationMs: this.step * this.p.dt,
      frameMs: this.frameSteps * this.p.dt,
      frames,
      frameOffsets: Uint32Array.from(this.stepOffsets),
      spikes: this.spikes.slice(0, this.nSpikes),
      counts: this.counts.slice(),
    };
  }
}
