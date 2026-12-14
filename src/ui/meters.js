// Horizontal meters for feelings and behaviour drives (0..1). One series per bar; the label names it.
export class Meters {
  constructor(container, items, tooltip) {
    this.tooltip = tooltip;
    this.rows = new Map();
    container.replaceChildren();
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'meter';
      row.innerHTML = `<span class="meter-label"></span><span class="meter-track"><span class="meter-fill"></span></span><span class="meter-value">0.00</span>`;
      row.querySelector('.meter-label').textContent = it.label;
      container.appendChild(row);
      const r = { el: row, fill: row.querySelector('.meter-fill'), value: row.querySelector('.meter-value'), tip: it.about || '' };
      row.addEventListener('mousemove', e => r.tip && this.tooltip.show(e.clientX, e.clientY, r.tip));
      row.addEventListener('mouseleave', () => this.tooltip.hide());
      this.rows.set(it.key, r);
    }
  }

  set(values) {
    for (const v of values) {
      const r = this.rows.get(v.key);
      if (!r) continue;
      const x = Math.max(0, Math.min(1, v.value || 0));
      r.fill.style.width = `${(x * 100).toFixed(1)}%`;
      r.value.textContent = x.toFixed(2);
      r.el.classList.toggle('active', x >= 0.15);
      if (v.tip !== undefined) r.tip = v.tip;
    }
  }
}

export class Tooltip {
  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'tooltip';
    this.el.hidden = true;
    document.body.appendChild(this.el);
  }
  show(x, y, html) {
    this.el.innerHTML = html;
    this.el.hidden = false;
    const r = this.el.getBoundingClientRect();
    const left = Math.min(window.innerWidth - r.width - 8, x + 14);
    const top = y + 16 + r.height > window.innerHeight ? y - r.height - 10 : y + 16;
    this.el.style.transform = `translate(${Math.max(4, left)}px, ${Math.max(4, top)}px)`;
  }
  hide() { this.el.hidden = true; }
}
