// Builds compact browser/server data from the raw FlyWire v783 + Shiu et al. files.
//   data/raw/Completeness_783.csv       neuron order (index = row)
//   data/raw/Connectivity_783.parquet   15.1M signed connections
//   data/raw/neuron_annotations.tsv     positions + cell types (flywire_annotations)
// Output: public/data/{connectome.json, conn-*.bin.gz, neurons.json, neurons.bin.gz, rootids.txt.gz, groups.json}
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { asyncBufferFromFile, parquetRead, parquetMetadataAsync } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { channels, readouts } from './groups.config.mjs';

const RAW = 'data/raw';
const OUT = 'public/data';
const SHARD_LIMIT = 24 * 1024 * 1024; // compressed bytes per shard (Cloudflare Pages caps files at 25 MiB)
fs.mkdirSync(OUT, { recursive: true });
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

// ---------- neurons ----------
const ids = fs.readFileSync(path.join(RAW, 'Completeness_783.csv'), 'utf8')
  .split(/\r?\n/).slice(1).filter(Boolean).map(l => l.split(',')[0]);
const N = ids.length;
const idToIdx = new Map(ids.map((id, i) => [id, i]));
log('neurons (Completeness_783):', N);

const tsv = fs.readFileSync(path.join(RAW, 'neuron_annotations.tsv'), 'utf8').split(/\r?\n/).filter(Boolean);
const H = tsv[0].split('\t');
const col = Object.fromEntries(H.map((h, i) => [h, i]));
const ann = new Array(N);
for (let k = 1; k < tsv.length; k++) {
  const r = tsv[k].split('\t');
  const i = idToIdx.get(r[col.root_id]);
  if (i !== undefined) ann[i] = r;
}
let missing = 0; for (let i = 0; i < N; i++) if (!ann[i]) missing++;
log('annotated:', N - missing, 'missing annotation:', missing);

function dict() { const list = [''], map = new Map([['', 0]]); return { list, code(v) { v = v || ''; let c = map.get(v); if (c === undefined) { c = list.length; list.push(v); map.set(v, c); } return c; } }; }
const D = { super_class: dict(), cell_class: dict(), cell_sub_class: dict(), cell_type: dict(), top_nt: dict(), side: dict() };

const pos = new Float32Array(N * 3);
const codes = { super_class: new Uint8Array(N), cell_class: new Uint8Array(N), cell_sub_class: new Uint8Array(N), cell_type: new Uint16Array(N), top_nt: new Uint8Array(N), side: new Uint8Array(N) };
const hasPos = new Uint8Array(N);
let sx = 0, sy = 0, sz = 0, np = 0;
for (let i = 0; i < N; i++) {
  const r = ann[i];
  if (!r) continue;
  for (const k of Object.keys(codes)) codes[k][i] = D[k].code(r[col[k]]);
  let x = r[col.soma_x], y = r[col.soma_y], z = r[col.soma_z];
  if (x === '' || x === undefined) { x = r[col.pos_x]; y = r[col.pos_y]; z = r[col.pos_z]; }
  if (x === '' || x === undefined) continue;
  // FlyWire voxels are 4 x 4 x 40 nm -> micrometres. Y grows ventrally, so flip it to point dorsal-up.
  const X = (+x * 4) / 1000, Y = -(+y * 4) / 1000, Z = -(+z * 40) / 1000;
  pos[i * 3] = X; pos[i * 3 + 1] = Y; pos[i * 3 + 2] = Z; hasPos[i] = 1;
  sx += X; sy += Y; sz += Z; np++;
}
const cx = sx / np, cy = sy / np, cz = sz / np;
for (let i = 0; i < N; i++) {
  if (!hasPos[i]) { pos[i * 3] = pos[i * 3 + 1] = pos[i * 3 + 2] = 0; continue; }
  pos[i * 3] -= cx; pos[i * 3 + 1] -= cy; pos[i * 3 + 2] -= cz;
}
for (const k of Object.keys(D)) if (D[k].list.length > (k === 'cell_type' ? 65535 : 255)) throw new Error(`too many ${k} values`);
log('dictionaries:', Object.fromEntries(Object.entries(D).map(([k, d]) => [k, d.list.length])));

// ---------- connectivity ----------
const file = await asyncBufferFromFile(path.join(RAW, 'Connectivity_783.parquet'));
const md = await parquetMetadataAsync(file);
const M = Number(md.num_rows);
const pre = new Uint32Array(M), post = new Uint32Array(M), w = new Int32Array(M);
const sink = { Presynaptic_Index: pre, Postsynaptic_Index: post, 'Excitatory x Connectivity': w };
let checked = 0;
await parquetRead({
  file, metadata: md, compressors,
  columns: Object.keys(sink),
  onChunk({ columnName, columnData, rowStart }) {
    const dst = sink[columnName];
    for (let k = 0; k < columnData.length; k++) dst[rowStart + k] = Number(columnData[k]);
  },
});
// Spot-check that the parquet's indices follow the Completeness_783 row order.
await parquetRead({
  file, metadata: md, compressors, columns: ['Presynaptic_ID', 'Presynaptic_Index'], rowStart: 0, rowEnd: 2000,
  onComplete(rows) { for (const [id, ix] of rows) { if (ids[Number(ix)] !== String(id)) throw new Error(`index mismatch at ${ix}`); checked++; } },
});
let wmin = Infinity, wmax = -Infinity, syn = 0, inh = 0;
for (let k = 0; k < M; k++) { const v = w[k]; if (v < wmin) wmin = v; if (v > wmax) wmax = v; syn += Math.abs(v); if (v < 0) inh++; }
log('connections:', M, 'synapses:', syn, 'inhibitory connections:', inh, 'weight range:', wmin, wmax, 'id check rows:', checked);
if (wmin < -32768 || wmax > 32767) throw new Error('weights exceed int16');

// CSR sorted by pre, then post.
const deg = new Uint32Array(N);
for (let k = 0; k < M; k++) deg[pre[k]]++;
const offs = new Uint32Array(N + 1);
for (let i = 0; i < N; i++) offs[i + 1] = offs[i] + deg[i];
const tgt = new Uint32Array(M), wt = new Int16Array(M);
const fill = offs.slice(0, N);
for (let k = 0; k < M; k++) { const p = fill[pre[k]]++; tgt[p] = post[k]; wt[p] = w[k]; }
for (let i = 0; i < N; i++) {
  const a = offs[i], b = offs[i + 1];
  if (b - a < 2) continue;
  const order = Array.from({ length: b - a }, (_, j) => a + j).sort((x, y) => tgt[x] - tgt[y]);
  const t2 = order.map(j => tgt[j]), w2 = order.map(j => wt[j]);
  for (let j = 0; j < t2.length; j++) { tgt[a + j] = t2[j]; wt[a + j] = w2[j]; }
}
log('CSR built');

// Shard format: for each neuron in range: varint(outdeg); outdeg x varint(delta target); outdeg x varint(zigzag weight).
function encodeRange(i0, i1) {
  const out = Buffer.alloc((offs[i1] - offs[i0]) * 8 + (i1 - i0) * 5);
  let p = 0;
  const vu = v => { while (v >= 0x80) { out[p++] = (v & 0x7f) | 0x80; v >>>= 7; } out[p++] = v; };
  for (let i = i0; i < i1; i++) {
    const a = offs[i], b = offs[i + 1];
    vu(b - a);
    let prev = 0;
    for (let j = a; j < b; j++) { vu(tgt[j] - prev); prev = tgt[j]; }
    for (let j = a; j < b; j++) { const v = wt[j]; vu(v >= 0 ? v * 2 : -v * 2 - 1); }
  }
  return out.subarray(0, p);
}
for (const f of fs.readdirSync(OUT)) if (/^conn-\d+\.bin\.gz$/.test(f)) fs.unlinkSync(path.join(OUT, f));
const shards = [];
const STEP = 2000;
let start = 0;
while (start < N) {
  // grow the neuron range until the compressed shard would pass the limit
  let end = Math.min(N, start + STEP), best = null;
  for (;;) {
    const gz = zlib.gzipSync(encodeRange(start, end), { level: 9 });
    if (gz.length > SHARD_LIMIT && best) break;
    best = { end, gz };
    if (end === N) break;
    end = Math.min(N, end + Math.max(STEP, Math.floor((end - start) * 0.5)));
  }
  const name = `conn-${shards.length}.bin.gz`;
  fs.writeFileSync(path.join(OUT, name), best.gz);
  shards.push({ file: name, neuronStart: start, neuronEnd: best.end, edges: offs[best.end] - offs[start], bytes: best.gz.length });
  log('shard', name, 'neurons', start, '-', best.end, (best.gz.length / 1048576).toFixed(1), 'MiB');
  start = best.end;
}
fs.writeFileSync(path.join(OUT, 'connectome.json'), JSON.stringify({
  format: 'flybrain-csr-v1', n: N, m: M, synapses: syn, source: 'FlyWire v783 via Shiu et al. 2024 (Connectivity_783.parquet)', shards,
}, null, 1));

// ---------- literature sign corrections (used by the 'stabilized' model) ----------
// FlyWire's predicted transmitter sets each neuron's sign in Shiu et al. Where the annotation's known_nt
// (from the literature) names one fast transmitter class unambiguously, it wins. Histamine (photoreceptors)
// is inhibitory. Antennal-lobe local neurons with no known transmitter follow FlyWire's own predicted
// transmitter (top_nt) where Shiu's file gives them the opposite sign (the two predictions disagree for 35 of
// them, and those 35 close an excitatory loop that keeps most smell, heat and humidity inputs firing after
// the input stops); those predicted serotonin/dopamine are treated as GABAergic, as most AL LNs are
// (Wilson & Laurent 2005; Chou et al. 2010).
const EXC = new Set(['acetylcholine']), INH = new Set(['gaba', 'glutamate', 'histamine']);
function knownSign(s) {
  if (!s) return 0;
  const toks = s.split(/[;,]/).map(t => t.trim()).filter(t => t && !t.endsWith('-negative'));
  const e = toks.some(t => EXC.has(t)), i = toks.some(t => INH.has(t));
  return e && !i ? 1 : i && !e ? -1 : 0;
}
function alLocalSign(r) {
  if (r[col.cell_class] !== 'ALLN') return 0;
  const nt = r[col.top_nt];
  if (nt === 'serotonin' || nt === 'dopamine') return -1;
  if (r[col.known_nt]) return 0; // a literature transmitter that names no single fast class: leave it alone
  return EXC.has(nt) ? 1 : INH.has(nt) ? -1 : 0;
}
const flip = new Uint8Array(N);
const flips = { literature: 0, al_local: 0 };
for (let i = 0; i < N; i++) {
  if (offs[i + 1] === offs[i]) continue;
  const r = ann[i];
  if (!r) continue;
  let s = knownSign(r[col.known_nt]), why = 'literature';
  if (!s) { s = alLocalSign(r); why = 'al_local'; }
  const shiu = Math.sign(wt[offs[i]]);
  if (s && shiu && s !== shiu) { flip[i] = 1; flips[why]++; }
}
const flipCount = flips.literature + flips.al_local;
log('sign corrections: neurons flipped', flipCount, flips);

// neurons.bin layout: pos f32[3N] | hasPos u8[N] | super u8 | class u8 | subclass u8 | nt u8 | side u8 | sign_flip u8 | (pad) | cell_type u16[N]
const parts = [pos, hasPos, codes.super_class, codes.cell_class, codes.cell_sub_class, codes.top_nt, codes.side, flip];
let off = 0; const layout = {};
const names = ['pos', 'hasPos', 'super_class', 'cell_class', 'cell_sub_class', 'top_nt', 'side', 'sign_flip'];
const bufs = [];
parts.forEach((p, k) => { layout[names[k]] = off; const b = Buffer.from(p.buffer, p.byteOffset, p.byteLength); bufs.push(b); off += b.length; });
const pad = (2 - (off % 2)) % 2; if (pad) { bufs.push(Buffer.alloc(pad)); off += pad; }
layout.cell_type = off; bufs.push(Buffer.from(codes.cell_type.buffer)); off += codes.cell_type.byteLength;
fs.writeFileSync(path.join(OUT, 'neurons.bin.gz'), zlib.gzipSync(Buffer.concat(bufs), { level: 9 }));
fs.writeFileSync(path.join(OUT, 'neurons.json'), JSON.stringify({
  n: N, bytes: off, layout, units: 'micrometres, centred; +y dorsal',
  signFix: { flipped: flipCount, ...flips, rule: 'known_nt (literature) fast transmitter overrides the predicted sign; AL local neurons with no literature transmitter follow their predicted transmitter (top_nt), with serotonin/dopamine treated as GABAergic' },
  dict: Object.fromEntries(Object.entries(D).map(([k, d]) => [k, d.list])),
}));
fs.writeFileSync(path.join(OUT, 'rootids.txt.gz'), zlib.gzipSync(ids.join('\n'), { level: 9 }));
log('wrote neurons');

// ---------- groups ----------
function match(i, s) {
  const r = ann[i]; if (!r) return false;
  for (const [k, v] of Object.entries(s)) {
    if (k === 'cell_type_re') { if (!new RegExp(v).test(r[col.cell_type])) return false; }
    else if (r[col[k]] !== v) return false;
  }
  return true;
}
function resolve(g) {
  const s = g.sel;
  if (s.calibrated) return { idx: [], pending: s.calibrated };
  if (s.ids) {
    const idx = s.ids.map(id => idToIdx.get(id)).filter(i => i !== undefined);
    return { idx, dropped: s.ids.length - idx.length };
  }
  const sels = s.any || [s];
  const idx = [];
  for (let i = 0; i < N; i++) if (sels.some(x => match(i, x))) idx.push(i);
  return { idx };
}
const out = { channels: [], readouts: [] };
let bad = [];
for (const [kind, list] of [['channels', channels], ['readouts', readouts]]) {
  for (const g of list) {
    const { idx, dropped, pending } = resolve(g);
    const { sel, ...meta } = g;
    out[kind].push({ ...meta, ...(pending ? { calibrateFrom: pending } : {}), idx });
    console.log(`  ${kind === 'channels' ? 'IN ' : 'OUT'} ${g.key.padEnd(10)} ${String(idx.length).padStart(5)} neurons${dropped ? ` (${dropped} Shiu IDs not in v783)` : ''}${pending ? ' (set by calibrate)' : ''}`);
    if (!idx.length && !pending) bad.push(g.key);
  }
}
// Keep calibration results from an earlier calibrate run.
const prevPath = path.join(OUT, 'groups.json');
if (fs.existsSync(prevPath)) {
  const prev = JSON.parse(fs.readFileSync(prevPath, 'utf8'));
  if (prev.calibration) out.calibration = prev.calibration;
  for (const r of out.readouts) { const p = prev.readouts?.find(x => x.key === r.key); if (r.calibrateFrom && p?.idx?.length) r.idx = p.idx; }
}
fs.writeFileSync(prevPath, JSON.stringify(out, null, 1));
if (bad.length) { console.error('EMPTY GROUPS:', bad.join(', ')); process.exit(1); }
log('done');
