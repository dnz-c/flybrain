// Spike raster of the stimulated inputs and the readout neurons. One row per group, one tick per spike;
// identity is carried by the row labels, so the ticks use only two colours (input / brain).
const INK = { stim: '#e24d8b', readout: '#0aac23', label: '#c9c9c9', muted: '#8a8a8a', grid: '#2a2a2a', cursor: '#ececec' };

export class Raster {
  constructor(container, tooltip) {
    this.container = container;
    this.tooltip = tooltip;
    this.canvas = document.createElement('canvas');
    this.cursor = document.createElement('div');
    this.cursor.className = 'raster-cursor';
    container.append(this.canvas, this.cursor);
    this.ctx = this.canvas.getContext('2d');
    this.rec = null;
    this.drawnFrames = 0;
    this.labelW = 128;
    this.rowH = 15;
    new ResizeObserver(() => this.redraw()).observe(container);
    this.canvas.addEventListener('mousemove', e => this.hover(e));
    this.canvas.addEventListener('mouseleave', () => this.tooltip.hide());
  }

  setRecording(rec) {
    this.rec = rec;
    this.redraw();
  }

  geometry() {
    const w = this.container.clientWidth;
    const rows = this.rec?.rows.length || 0;
    return { w, h: Math.max(40, rows * this.rowH + 18), plotX: this.labelW, plotW: Math.max(10, w - this.labelW - 8) };
  }

  redraw() {
    const g = this.geometry();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(g.w * dpr);
    this.canvas.height = Math.round(g.h * dpr);
    this.canvas.style.width = `${g.w}px`;
    this.canvas.style.height = `${g.h}px`;
    this.container.style.height = `${g.h}px`;
    const c = this.ctx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, g.w, g.h);
    this.drawnFrames = 0;
    this.drawnTicks = null;
    if (!this.rec) return;
    c.font = '11px system-ui, sans-serif';
    c.textBaseline = 'middle';
    this.rec.rows.forEach((row, r) => {
      const y = r * this.rowH;
      c.fillStyle = INK.label;
      c.fillText(row.label.length > 22 ? `${row.label.slice(0, 21)}…` : row.label, 0, y + this.rowH / 2, this.labelW - 8);
      c.fillStyle = INK.grid;
      c.fillRect(g.plotX, y + this.rowH - 1, g.plotW, 1);
    });
    // stimulus bars under the input rows
    const yAxis = this.rec.rows.length * this.rowH + 4;
    c.fillStyle = INK.muted;
    const D = this.rec.durationMs;
    for (const t of [0, D / 2, D]) {
      const x = g.plotX + (t / D) * g.plotW;
      c.textAlign = t === 0 ? 'left' : t === D ? 'right' : 'center';
      c.fillText(`${Math.round(t)} ms`, x, yAxis + 6);
    }
    c.textAlign = 'left';
    this.drawnTicks = this.rec.rows.map(() => 0);
    this.update();
  }

  // Draw ticks that arrived since the last call.
  update() {
    const rec = this.rec;
    if (!rec || !this.drawnTicks) return;
    const g = this.geometry(), c = this.ctx, D = rec.durationMs;
    rec.rows.forEach((row, r) => {
      const t = row.ticks, n = row.idx.length, y0 = r * this.rowH + 3, hh = this.rowH - 7;
      c.fillStyle = row.kind === 'stim' ? INK.stim : INK.readout;
      for (let k = this.drawnTicks[r]; k < t.length; k += 2) {
        const x = g.plotX + (t[k] / D) * g.plotW;
        const y = y0 + (n > 1 ? (t[k + 1] / (n - 1)) * hh : hh / 2);
        c.fillRect(x, y, 1.2, 1.2);
      }
      this.drawnTicks[r] = t.length;
    });
  }

  setTime(tMs) {
    if (!this.rec) { this.cursor.style.display = 'none'; return; }
    const g = this.geometry();
    this.cursor.style.display = '';
    this.cursor.style.height = `${this.rec.rows.length * this.rowH}px`;
    this.cursor.style.transform = `translateX(${g.plotX + (Math.min(tMs, this.rec.durationMs) / this.rec.durationMs) * g.plotW}px)`;
  }

  hover(e) {
    const rec = this.rec;
    if (!rec) return;
    const r = this.canvas.getBoundingClientRect(), g = this.geometry();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const row = rec.rows[Math.floor(y / this.rowH)];
    if (!row || x < g.plotX) { this.tooltip.hide(); return; }
    const t = Math.round(((x - g.plotX) / g.plotW) * rec.durationMs);
    const ri = rec.rows.indexOf(row);
    let s = 0;
    const f0 = Math.max(0, t - 12), f1 = Math.min(rec.frames, t + 13);
    for (let f = f0; f < f1; f++) s += rec.rowFrame[ri][f];
    const rate = f1 > f0 ? s / row.idx.length / ((f1 - f0) / 1000) : 0;
    this.tooltip.show(e.clientX, e.clientY,
      `<b>${row.label}</b><br>${row.idx.length} neuron${row.idx.length === 1 ? '' : 's'} · ${row.kind === 'stim' ? 'stimulated input' : 'readout'}<br>t = ${t} ms · ${rate.toFixed(1)} Hz per neuron (±12 ms)`);
  }
}
