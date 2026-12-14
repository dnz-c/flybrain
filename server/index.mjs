// FlyBrain local server: serves the built page, runs the brain, and exposes it to any agent over
// REST and MCP (Streamable HTTP). Runs started by agents are pushed to open pages over /live.
// Binds to 127.0.0.1 only and refuses requests whose Host or Origin isn't local (DNS rebinding).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { loadNeurons, loadGroups } from '../src/sim/load-node.js';
import { channelList, LIMITS } from '../src/protocol/stimulus.js';
import { sensoryCatalogue, describeSense, choosableSenses } from '../src/protocol/senses.js';
import { MODELS, DEFAULT_MODEL } from '../src/sim/models.js';
import { DECODE_SYSTEM } from '../src/protocol/prompts.js';
import { handleProxy } from '../src/llm/providers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const PORT = Number(process.env.PORT || 8787);
const HOST = '127.0.0.1';
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const MAX_RUNS = 30;

const neurons = loadNeurons();
const groups = loadGroups();
const connMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/data/connectome.json'), 'utf8'));
const dict = neurons.meta.dict;

/* ---------- simulation thread ---------- */
const worker = new Worker(new URL('./sim-worker.mjs', import.meta.url));
const pending = new Map();
let simReady = false;
const readyPromise = new Promise((resolve, reject) => {
  worker.on('message', m => {
    if (m.type === 'ready') { simReady = true; resolve(); return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.type === 'done') p.resolve(m); else p.reject(Object.assign(new Error(m.message), { status: 400 }));
  });
  worker.on('error', reject);
});
worker.on('exit', code => { if (code) console.error(`simulation thread exited (${code})`); });

const runs = new Map(); // id -> run
let silenced = { indices: [], description: 'nothing' };

async function stimulate(input, source) {
  await readyPromise;
  const id = randomUUID().slice(0, 8);
  const seed = Number.isInteger(input.seed) ? input.seed : 1 + Math.floor(Math.random() * 1e6);
  const model = MODELS[input.model] ? input.model : DEFAULT_MODEL;
  const program = { stimuli: input.stimuli || [], duration_ms: input.duration_ms, rationale: input.rationale };
  const done = await new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, program, model, seed, silence: silenced.indices });
  });
  const run = {
    id, source, model: done.model, seed: done.seed, program: done.program, warnings: done.warnings,
    report: { ...done.report, ...(silenced.indices.length ? { silenced: silenced.description } : {}) },
    computeMs: done.computeMs, frames: done.frames, frameOffsets: done.frameOffsets, spikes: done.spikes, at: Date.now(),
  };
  runs.set(id, run);
  while (runs.size > MAX_RUNS) runs.delete(runs.keys().next().value);
  broadcast({ type: 'run', id, source, model: run.model, seed: run.seed, program: run.program, report: run.report });
  return run;
}

const runSummary = run => ({
  run_id: run.id, model: run.model, seed: run.seed, program: run.program, compute_ms: run.computeMs,
  ...(run.warnings.length ? { warnings: run.warnings } : {}), report: run.report,
  view: `http://${HOST}:${PORT}/ (open pages replay this run live)`,
});

// Binary spikes: u32 'FBR1', frames, nSpikes, 0 | u32 frameOffsets[frames+1] | i32 spikes[nSpikes]
function spikesBinary(run) {
  const head = new Uint32Array([0x31524246, run.frames, run.spikes.length, 0]);
  return Buffer.concat([Buffer.from(head.buffer), Buffer.from(run.frameOffsets.buffer, run.frameOffsets.byteOffset, run.frameOffsets.byteLength), Buffer.from(run.spikes.buffer, run.spikes.byteOffset, run.spikes.byteLength)]);
}

/* ---------- neuron search and lesions ---------- */
function findNeurons(query, limit = 10) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const byType = new Map();
  for (let i = 0; i < neurons.meta.n; i++) {
    const type = dict.cell_type[neurons.cellType[i]] || '';
    const hay = [type, dict.cell_class[neurons.cellClass[i]], dict.cell_sub_class[neurons.cellSubClass[i]], dict.super_class[neurons.superClass[i]]];
    if (!hay.some(h => h && h.toLowerCase().includes(q))) continue;
    const key = type || `(${dict.super_class[neurons.superClass[i]]} / ${dict.cell_class[neurons.cellClass[i]] || '?'})`;
    const o = byType.get(key) || { cell_type: key, super_class: dict.super_class[neurons.superClass[i]], cell_class: dict.cell_class[neurons.cellClass[i]] || undefined, transmitter: dict.top_nt[neurons.nt[i]] || undefined, count: 0, root_ids: [], exact: type.toLowerCase() === q };
    o.count++;
    if (o.root_ids.length < 3) o.root_ids.push(neurons.rootIds[i]);
    byType.set(key, o);
  }
  return [...byType.values()].sort((a, b) => b.exact - a.exact || b.count - a.count).slice(0, limit).map(({ exact, ...o }) => o);
}

function setSilenced({ cell_types = [], groups: keys = [], clear = false }) {
  if (clear) { silenced = { indices: [], description: 'nothing' }; return silenced; }
  const types = new Set(cell_types.map(t => t.toLowerCase()));
  const set = new Set(silenced.indices);
  for (let i = 0; i < neurons.meta.n; i++) if (types.has((dict.cell_type[neurons.cellType[i]] || '').toLowerCase())) set.add(i);
  const unknown = [];
  for (const k of keys) {
    const g = [...groups.channels, ...groups.readouts].find(x => x.key === k);
    if (g) g.idx.forEach(i => set.add(i)); else unknown.push(k);
  }
  const parts = [...(silenced.indices.length ? [silenced.description] : []), ...cell_types, ...keys.filter(k => !unknown.includes(k))];
  silenced = { indices: [...set], description: parts.length ? parts.join(', ') : 'nothing' };
  return { ...silenced, unknown };
}

/* ---------- MCP ---------- */
const channelInfo = () => ({
  channels: channelList(groups),
  sensory_neurons: {
    about: 'Every sensory neuron type in the connectome. To reach the fly as the world would, give a stimulus one of these as cell_type, alone or combined (e.g. several olfactory glomeruli for a fruit odour). channels above are ready-made sets, and the only way to show visual events such as looming.',
    types: choosableSenses(sensoryCatalogue(neurons)).map(e => ({ cell_type: e.name, neurons: e.count, modality: e.modality, detects: describeSense(e) || undefined })),
  },
  direct_activation: 'Any other neuron can be switched on directly (like optogenetics): give a stimulus a cell_type from find_neurons (e.g. "DNp01") or root_ids (FlyWire root ids as strings). That skips the senses; the report marks it as direct.',
  readouts: groups.readouts.map(r => ({ key: r.key, label: r.label, role: r.role, about: r.about, neurons: r.idx.length })),
  models: Object.fromEntries(Object.entries(MODELS).map(([k, m]) => [k, { label: m.label, about: m.about }])),
  default_model: DEFAULT_MODEL,
  limits: LIMITS,
});

const text = obj => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1) }] });
const toolError = e => ({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });

function buildMcp() {
  const mcp = new McpServer({ name: 'flybrain', version: VERSION }, {
    instructions: 'A spiking simulation of the complete adult fruit-fly brain (FlyWire v783, 138,639 neurons, Shiu et al. 2024 model). The fly understands no language: to "ask" it something, choose sensory stimuli with stimulate_fly and read the measured brain report. Speak for the fly only from that report (the fly_voice prompt has the rules).',
  });

  mcp.registerTool('list_sensory_channels', {
    title: 'List sensory channels',
    description: 'Lists what can reach the fly: ready-made sensory channels (taste, smell, touch/wind, hearing, vision, temperature) and every sensory neuron type in the connectome (about 200: olfactory glomeruli, taste, heat, humidity, hearing, bristles, photoreceptors), plus how to activate any other neurons directly, the readout neuron groups the report measures, and the two model versions.',
    annotations: { readOnlyHint: true },
  }, async () => text(channelInfo()));

  mcp.registerTool('stimulate_fly', {
    title: 'Stimulate the fly brain',
    description: `Drives neurons with Poisson spike trains, simulates the whole brain (138,639 neurons) and returns a report measured from the spikes: behaviour drives (feed, escape, groom, walk, back up, turn), functional "feelings" (appetite, alarm, irritation, reward, punishment, arousal), a mood word from a fixed rule, readout firing rates, the most active cell types, and whether runaway activity occurred. rate_hz: 50 faint, 150 clear, ${LIMITS.maxRateHz} max. Total duration up to ${LIMITS.maxDurationMs} ms. An empty stimuli list runs the brain with no input. Each stimulus has exactly one target: channel (a sense, as the fly would experience it), cell_type (every neuron of a FlyWire cell type, switched on directly like optogenetics; find names with find_neurons) or root_ids (up to ${LIMITS.maxListed} FlyWire root ids, as strings). Open pages of the FlyBrain app replay the run in 3D.`,
    inputSchema: {
      stimuli: z.array(z.object({
        channel: z.string().optional().describe('a sense: channel key from list_sensory_channels, e.g. "sugar", "looming", "wind"'),
        cell_type: z.string().optional().describe('or: an exact FlyWire cell type to switch on directly, e.g. "DNp01" (giant fiber), "MDN", "PAM08"'),
        root_ids: z.array(z.string()).max(LIMITS.maxListed).optional().describe('or: FlyWire root ids (strings) of individual neurons to switch on directly'),
        rate_hz: z.number().positive().max(LIMITS.maxRateHz).optional().describe('Poisson input rate driving the target neurons (default 150)'),
        onset_ms: z.number().min(0).optional().describe('when the stimulus starts (default 0)'),
        duration_ms: z.number().positive().optional().describe('how long it lasts (default 500)'),
      })).max(LIMITS.maxStimuli),
      duration_ms: z.number().positive().max(LIMITS.maxDurationMs).optional().describe('total simulated time; at least 150 ms after the last stimulus is always added'),
      seed: z.number().int().optional().describe('random seed for the Poisson input; the same seed gives identical spikes'),
      model: z.enum(Object.keys(MODELS)).optional().describe(`"stabilized" (default), "adaptive" (stabilized plus spike-frequency adaptation: no runaway, lower firing rates) or "shiu2024" (the published model, prone to runaway activity for smells and temperature)`),
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  }, async args => {
    try { return text(runSummary(await stimulate(args, 'mcp'))); } catch (e) { return toolError(e); }
  });

  mcp.registerTool('silence_neurons', {
    title: 'Silence neurons (lesion)',
    description: 'Silences neurons for all later runs, as in Shiu et al.\'s in-silico lesion experiments: their output synapses are set to zero. Give exact cell types (see find_neurons) and/or channel or readout keys. Use clear=true to restore the intact brain.',
    inputSchema: {
      cell_types: z.array(z.string()).optional(),
      groups: z.array(z.string()).optional().describe('channel or readout keys from list_sensory_channels'),
      clear: z.boolean().optional(),
    },
  }, async args => {
    const s = setSilenced(args);
    return text({ silenced_neurons: s.indices.length, silenced: s.description, ...(s.unknown?.length ? { unknown_groups: s.unknown } : {}) });
  });

  mcp.registerTool('find_neurons', {
    title: 'Find neurons',
    description: 'Searches the FlyWire annotations by cell type, class or super class (case-insensitive substring), e.g. "DNp01", "PAM", "Kenyon", "descending". Returns matching cell types with counts, transmitter and example root ids.',
    inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(50).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ query, limit }) => text(findNeurons(query, limit ?? 10)));

  mcp.registerPrompt('fly_voice', {
    title: 'Speak as the fly',
    description: 'How to answer a question "as the fly" from a stimulate_fly report.',
    argsSchema: { question: z.string().optional() },
  }, ({ question }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `${question ? `Someone said to the fly: "${question}"\n\n` : ''}1. Call list_sensory_channels. 2. Decide what, if anything, would physically reach the fly and which of its sensory neurons detect it: ready-made channels, or sensory neuron types (as cell_type), combined the way a real stimulus would. It understands no words; facts and abstract questions mean no stimulus. Don't switch on non-sensory neurons here: the brain has to produce the reaction itself. 3. Call stimulate_fly. 4. Answer from the report only, following these rules:\n\n${DECODE_SYSTEM}`,
      },
    }],
  }));
  return mcp;
}

async function handleMcp(req, res, body) {
  // Stateless: a fresh server and transport per request.
  const mcp = buildMcp();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); mcp.close(); });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, body);
}

/* ---------- HTTP ---------- */
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
function isLocalRequest(req) {
  if (!LOCAL_HOST.test(req.headers.host || '')) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true; // curl, MCP clients
  try { return LOCAL_HOST.test(new URL(origin).host); } catch { return false; }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.gz': 'application/octet-stream', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json' };

function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('request body too large'), { status: 413 })); req.destroy(); } else parts.push(c); });
    req.on('end', () => {
      if (!parts.length) return resolve(undefined);
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch { reject(Object.assign(new Error('body is not valid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('The page has not been built yet. Run "npm run build", or use "npm run dev" for the dev server (it talks to this server).');
  }
  let rel = decodeURIComponent(urlPath);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(DIST, `.${rel}`);
  if (!file.startsWith(DIST + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      if (path.extname(rel)) { res.writeHead(404); return res.end('not found'); }
      return serveStatic(req, res, '/');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'content-length': st.size, 'cache-control': rel.startsWith('/assets/') ? 'max-age=31536000, immutable' : 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (!isLocalRequest(req)) { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('FlyBrain only accepts requests from this machine.'); }
  try {
    const p = url.pathname;
    if (p === '/mcp') {
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      return await handleMcp(req, res, body);
    }
    if (p === '/api/health') {
      return sendJson(res, 200, { app: 'flybrain', version: VERSION, ready: simReady, neurons: neurons.meta.n, connections: connMeta.m, synapses: connMeta.synapses, models: Object.keys(MODELS), default_model: DEFAULT_MODEL, mcp: '/mcp', live_pages: wss.clients.size, runs: runs.size, silenced: silenced.description });
    }
    if (p === '/api/channels' && req.method === 'GET') return sendJson(res, 200, channelInfo());
    if (p === '/api/stimulate' && req.method === 'POST') {
      const body = (await readBody(req)) || {};
      return sendJson(res, 200, runSummary(await stimulate(body, 'rest')));
    }
    if (p === '/api/neurons' && req.method === 'GET') return sendJson(res, 200, findNeurons(url.searchParams.get('q'), Number(url.searchParams.get('limit')) || 10));
    if (p === '/api/silence' && req.method === 'POST') {
      const s = setSilenced((await readBody(req)) || {});
      return sendJson(res, 200, { silenced_neurons: s.indices.length, silenced: s.description, ...(s.unknown?.length ? { unknown_groups: s.unknown } : {}) });
    }
    let m;
    if ((m = /^\/api\/runs\/([\w-]+)(\/spikes)?$/.exec(p)) && req.method === 'GET') {
      const run = runs.get(m[1]);
      if (!run) return sendJson(res, 404, { error: 'unknown or expired run id' });
      if (!m[2]) return sendJson(res, 200, runSummary(run));
      const buf = spikesBinary(run);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length, 'cache-control': 'no-store' });
      return res.end(buf);
    }
    if (p === '/api/llm' && req.method === 'POST') {
      const body = await readBody(req);
      try { return sendJson(res, 200, await handleProxy(body || {})); } catch (e) { return sendJson(res, 502, { error: e.message }); }
    }
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'unknown endpoint' });
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, p);
  } catch (e) {
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message });
    else res.end();
  }
});

/* ---------- live page feed ---------- */
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const p = new URL(req.url, `http://${HOST}`).pathname;
  if (p !== '/live' || !isLocalRequest(req)) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});
wss.on('connection', ws => ws.send(JSON.stringify({ type: 'hello', version: VERSION })));
function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
}

server.listen(PORT, HOST, () => {
  console.log(`FlyBrain ${VERSION} on http://${HOST}:${PORT}`);
  console.log(`  page   http://${HOST}:${PORT}/${fs.existsSync(path.join(DIST, 'index.html')) ? '' : '  (run "npm run build" first)'}`);
  console.log(`  MCP    http://${HOST}:${PORT}/mcp   e.g. claude mcp add --transport http flybrain http://${HOST}:${PORT}/mcp`);
  console.log(`  REST   POST /api/stimulate · GET /api/channels · GET /api/runs/:id/spikes`);
  readyPromise.then(() => console.log('  brain loaded: ready'));
});
