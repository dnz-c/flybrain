// Direct targets: every neuron of a FlyWire cell type, or neurons listed one by one. Driving them skips the
// senses, like the optogenetic activation experiments in Shiu et al. 2024. Browser and Node.
// neurons: { meta, cellType, cellClass, superClass, nt, rootIds? } (see sim/neurons.js and the loaders).

const cache = new WeakMap();

function index(neurons) {
  let x = cache.get(neurons);
  if (x) return x;
  const names = neurons.meta.dict.cell_type;
  const byCode = new Map();
  for (let i = 0; i < neurons.meta.n; i++) {
    const c = neurons.cellType[i];
    if (!names[c]) continue;
    let list = byCode.get(c);
    if (!list) byCode.set(c, list = []);
    list.push(i);
  }
  const types = [...byCode].map(([c, idx]) => ({ name: names[c], lower: names[c].toLowerCase(), idx }));
  x = { types, byName: new Map(types.map(t => [t.lower, t])), roots: null };
  cache.set(neurons, x);
  return x;
}

// Every named cell type: [{ name, lower, idx }].
export const cellTypes = neurons => index(neurons).types;

export const cellTypeOf = (neurons, i) => neurons.meta.dict.cell_type[neurons.cellType[i]] || '';

// { name, idx } for an exact (case-insensitive) FlyWire cell type, or null.
export function findCellType(neurons, name) {
  return index(neurons).byName.get(String(name).trim().toLowerCase()) || null;
}

// FlyWire root id (a string: they don't fit in a double) -> neuron index, or -1.
export function rootIndex(neurons, id) {
  if (!neurons.rootIds) return -1;
  const x = index(neurons);
  if (!x.roots) x.roots = new Map(neurons.rootIds.map((r, i) => [r, i]));
  const i = x.roots.get(String(id).trim());
  return i !== undefined && i < neurons.meta.n ? i : -1;
}

// Cell types whose name contains q: the exact match first, then names starting with q, then the largest.
export function searchCellTypes(neurons, q, limit = 8) {
  const s = String(q).trim().toLowerCase();
  if (!s) return [];
  const d = neurons.meta.dict;
  return index(neurons).types.filter(t => t.lower.includes(s))
    .sort((a, b) => (b.lower === s) - (a.lower === s) || b.lower.startsWith(s) - a.lower.startsWith(s)
      || b.idx.length - a.idx.length || a.lower.localeCompare(b.lower))
    .slice(0, limit)
    .map(t => {
      const i = t.idx[0];
      return { name: t.name, count: t.idx.length, super_class: d.super_class[neurons.superClass[i]] || '', cell_class: d.cell_class[neurons.cellClass[i]] || '', transmitter: d.top_nt[neurons.nt[i]] || '' };
    });
}
