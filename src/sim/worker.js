// Browser Web Worker: downloads the connectome, holds the brain, runs stimulus programs.
import { allocConnectome, decodeShard, withEdgeStarts } from './connectome.js';
import { viewNeurons } from './neurons.js';
import { createContext, runJob } from './runner.js';

let ctx = null;
let current = 0; // id of the run in progress; a newer run cancels it

// Yield to the event loop between chunks so a new "run" message can cancel the old one.
const channel = new MessageChannel();
const waiting = [];
channel.port1.onmessage = () => waiting.shift()?.();
const pause = () => new Promise(r => { waiting.push(r); channel.port2.postMessage(0); });

async function gunzipIfNeeded(bytes) {
  // Some static hosts serve .gz files with Content-Encoding: gzip, so the browser has already inflated them.
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function fetchBytes(url, onBytes) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); size += value.length; onBytes(value.length);
  }
  const out = new Uint8Array(size);
  let p = 0;
  for (const v of parts) { out.set(v, p); p += v.length; }
  return gunzipIfNeeded(out);
}

const fetchJson = async url => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
};

async function load(base) {
  const [cmeta, nmeta, groups] = await Promise.all([
    fetchJson(`${base}connectome.json`), fetchJson(`${base}neurons.json`), fetchJson(`${base}groups.json`),
  ]);
  withEdgeStarts(cmeta);
  const files = [{ file: 'neurons.bin.gz', bytes: 1.9e6 }, { file: 'rootids.txt.gz', bytes: 4.8e5 }, ...cmeta.shards];
  const total = files.reduce((s, f) => s + f.bytes, 0);
  let loaded = 0, lastPost = 0;
  const onBytes = n => {
    loaded += n;
    const t = performance.now();
    if (t - lastPost > 80) { lastPost = t; postMessage({ type: 'progress', loaded: Math.min(loaded, total), total, phase: 'download' }); }
  };

  const neuronBytes = fetchBytes(`${base}neurons.bin.gz`, onBytes);
  const rootBytes = fetchBytes(`${base}rootids.txt.gz`, onBytes);
  const shardBytes = cmeta.shards.map(s => fetchBytes(`${base}${s.file}`, onBytes));

  const nb = await neuronBytes;
  const nab = nb.buffer.slice(nb.byteOffset, nb.byteOffset + nb.byteLength);
  const neurons = { meta: nmeta, ...viewNeurons(nmeta, nab) };
  const rootIds = new TextDecoder().decode(await rootBytes).split('\n');
  neurons.rootIds = rootIds;
  // The page can draw the brain while the synapses are still arriving.
  postMessage({ type: 'neurons', meta: nmeta, buffer: nab.slice(0), groups, rootIds });

  const conn = allocConnectome(cmeta);
  for (let k = 0; k < cmeta.shards.length; k++) {
    const bytes = await shardBytes[k];
    postMessage({ type: 'progress', loaded: Math.min(loaded, total), total, phase: 'decode' });
    decodeShard(conn, cmeta.shards[k], bytes);
  }
  ctx = createContext({ conn, neurons, groups });
  postMessage({ type: 'ready', synapses: cmeta.synapses, connections: cmeta.m });
}

async function run(msg) {
  const id = msg.id;
  current = id;
  try {
    const out = await runJob(ctx, msg, {
      pause,
      cancelled: () => current !== id,
      onFrames: f => postMessage({ type: 'frames', id, ...f }, [f.offsets.buffer, f.spikes.buffer]),
    });
    if (!out) return; // cancelled by a newer run
    const counts = Uint32Array.from(out.result.counts);
    postMessage({
      type: 'done', id, model: out.model, seed: out.seed, program: out.program, warnings: out.warnings,
      report: out.report, computeMs: out.computeMs, frames: out.result.frames, counts,
    }, [counts.buffer]);
  } catch (e) {
    postMessage({ type: 'error', id, message: e.message });
  }
}

onmessage = e => {
  const msg = e.data;
  if (msg.type === 'load') load(msg.base).catch(err => postMessage({ type: 'error', id: 0, message: err.message }));
  else if (msg.type === 'run') {
    if (!ctx) postMessage({ type: 'error', id: msg.id, message: 'the connectome is still loading' });
    else run(msg);
  } else if (msg.type === 'cancel') current = 0;
};
