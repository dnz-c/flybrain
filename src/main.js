import { SimClient } from './sim/client.js';
import { MODELS, DEFAULT_MODEL } from './sim/models.js';
import { BrainView } from './viz/brain.js';
import { Recording } from './viz/recording.js';
import { Raster } from './viz/raster.js';
import { Meters, Tooltip } from './ui/meters.js';
import { LlmSettings } from './ui/settings.js';
import { complete } from './llm/providers.js';
import { encodeSystem, encodeUser, encodeSchema, DECODE_SYSTEM, decodeUser, DECODE_SCHEMA, extractJson } from './protocol/prompts.js';
import { channelList, validateProgram, resolveStimulus, LIMITS } from './protocol/stimulus.js';
import { searchCellTypes, findCellType, cellTypeOf } from './protocol/targets.js';
import { sensoryCatalogue, catalogueText, choosableSenses } from './protocol/senses.js';
import { diagStart, diagStep, diagFrame, diagSim, diagFinish, watchLongTasks, showPreviousFreeze } from './ui/diag.js';
import { BEHAVIOURS, FEELINGS } from './protocol/report.js';

const $ = sel => document.querySelector(sel);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const fmt = n => n.toLocaleString('en-US');

const S = {
  neurons: null, groups: null, view: null, raster: null, feelings: null, behaviours: null,
  rec: null, playT: 0, playing: false, speed: 0.2, lastApplied: -1, buffering: false,
  model: localStorage.getItem('flybrain.model') || DEFAULT_MODEL, history: [], busy: false, selected: -1,
  centroids: new Map(), server: false,
};
if (!MODELS[S.model]) S.model = DEFAULT_MODEL;

const tooltip = new Tooltip();
const settings = new LlmSettings($('#settings'));
const sim = new SimClient();

/* ---------- header ---------- */
const modelSel = $('#brain-model');
for (const [k, m] of Object.entries(MODELS)) modelSel.add(new Option(m.label, k));
modelSel.value = S.model;
modelSel.title = MODELS[S.model].about;
modelSel.addEventListener('change', () => {
  S.model = modelSel.value;
  modelSel.title = MODELS[S.model].about;
  localStorage.setItem('flybrain.model', S.model);
});
function refreshLlmPill() {
  $('#llm-label').textContent = settings.configured ? settings.describe() : 'Connect an LLM';
  $('#llm-button').classList.toggle('ok', settings.configured);
}
$('#llm-button').addEventListener('click', () => settings.open());
settings.addEventListener('change', refreshLlmPill);
refreshLlmPill();

/* ---------- loading ---------- */
sim.addEventListener('progress', e => {
  const { loaded, total, phase } = e.detail;
  $('#loading-fill').style.width = `${((100 * loaded) / total).toFixed(1)}%`;
  $('#loading-text').textContent = phase === 'decode'
    ? 'Decoding 15.1 million connections…'
    : `${(loaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB · 138,639 neurons · 54.5 million synapses`;
});
sim.addEventListener('neurons', e => setupScene(e.detail, sim.groups));
sim.addEventListener('ready', e => {
  $('#loading').classList.add('done');
  $('#ask-send').disabled = false;
  $('#m-run').disabled = false;
  setStatus(`ready · ${fmt(e.detail.connections)} connections`);
});
sim.addEventListener('error', e => {
  $('#loading').classList.add('error');
  $('#loading-text').textContent = `Could not load the brain: ${e.detail.message}`;
});
sim.load(new URL('data/', document.baseURI).href);

function setupScene(neurons, groups) {
  S.neurons = neurons;
  S.groups = groups;
  S.view = new BrainView($('#stage'), neurons);
  S.view.onContextLost = () => diagStep('3D view lost its GPU context');
  S.view.onContextRestored = () => diagStep('3D view got its GPU context back');
  S.raster = new Raster($('#raster'), tooltip);
  S.feelings = new Meters($('#feelings'), FEELINGS, tooltip);
  S.behaviours = new Meters($('#behaviours'), BEHAVIOURS, tooltip);
  // Inputs are bilateral, so their label goes on one hemisphere (off the midline where readouts sit).
  for (const g of groups.channels) S.centroids.set(g.key, centroid(oneSide(g.idx)));
  for (const g of groups.readouts) S.centroids.set(g.key, centroid(g.idx));
  buildManual(groups);
  requestAnimationFrame(tick);
}

function oneSide(idx) {
  const p = S.neurons.pos, has = S.neurons.hasPos;
  const left = idx.filter(i => has[i] && p[3 * i] < 0), right = idx.filter(i => has[i] && p[3 * i] >= 0);
  return left.length >= right.length && left.length ? left : right.length ? right : idx;
}

function centroid(idx) {
  const p = S.neurons.pos, has = S.neurons.hasPos;
  let x = 0, y = 0, z = 0, c = 0;
  for (const i of idx) if (has[i]) { x += p[3 * i]; y += p[3 * i + 1]; z += p[3 * i + 2]; c++; }
  return c ? [x / c, y / c, z / c] : [0, 0, 0];
}

/* ---------- freeze diagnostics ---------- */
showPreviousFreeze();
watchLongTasks();
function diagInfo(kind) {
  let gpu = '?';
  try { const gl = S.view.renderer.getContext(), x = gl.getExtension('WEBGL_debug_renderer_info'); gpu = x ? gl.getParameter(x.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); } catch { /* no context */ }
  const c = S.view?.renderer.domElement;
  return { kind, model: S.model, speed: S.speed, ua: navigator.userAgent, gpu, screen: `${innerWidth}x${innerHeight} @${devicePixelRatio}, canvas ${c?.width}x${c?.height}` };
}

/* ---------- running and replaying ---------- */
function setStatus(text) { $('#run-status').textContent = text; }

// Starts a local run. Returns the worker's "done" message (report etc.).
function startRun(program, { seed, title = '' } = {}) {
  const rec = new Recording({ program, groups: S.groups, model: S.model, n: S.neurons.meta.n, neurons: S.neurons, title });
  showRecording(rec);
  setStatus('simulating…');
  diagStep('simulation started', `${program.duration_ms} ms, ${program.stimuli.length} inputs`);
  const handle = sim.run({ program, model: S.model, seed }, f => {
    if (S.rec !== rec || S.displayError) return;
    try { rec.ingest(f); } catch (e) { reportDisplayError(e); return; }
    diagSim(rec.frames);
    setStatus(`simulating… ${rec.frames} / ${rec.durationMs} ms`);
  });
  return handle.done.then(done => {
    diagStep('simulation done', `${done.computeMs} ms of compute`);
    rec.finish({ report: done.report, counts: done.counts });
    if (S.rec === rec) {
      const ms = done.computeMs;
      if (!S.displayError) setStatus(`${done.program.duration_ms} ms simulated in ${ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`}`);
      showReport(rec);
    }
    return done;
  });
}

function showRecording(rec) {
  S.rec = rec;
  S.displayError = null;
  S.playT = 0;
  S.lastApplied = -1;
  S.playing = true;
  S.view.clearSpikes();
  S.view.setStimulated(rec.stimIdx);
  S.summaryFor = null;
  S.summaryMix = 0;
  S.view.setSummaryMix(0);
  const labels = rec.rows.map(r => ({ key: r.key, text: r.label, kind: r.kind, pos: S.centroids.get(r.key) || centroid(oneSide(r.idx)) }));
  S.view.setLabels(labels);
  S.raster.setRecording(rec);
  $('#scrub').max = rec.durationMs;
  $('#scrub').disabled = false;
  $('#play').disabled = false;
  $('#mood').textContent = '…';
  $('#mood').classList.add('pending');
  $('#brain-stats').textContent = '';
  $('#runaway').hidden = true;
  $('#top-types').replaceChildren();
  closeInspector();
}

const decayMs = () => Math.min(80, Math.max(4, 140 * S.speed));

function applyUpTo(t) {
  const rec = S.rec;
  const fEnd = Math.min(rec.frames, Math.floor(t) + 1);
  for (let f = S.lastApplied + 1; f < fEnd; f++) {
    const [a, b] = rec.frameRange(f);
    S.view.markSpikes(rec.spikes, a, b, f);
  }
  if (fEnd - 1 > S.lastApplied) S.lastApplied = fEnd - 1;
}

function seek(t) {
  const rec = S.rec;
  if (!rec) return;
  S.playT = Math.max(0, Math.min(t, rec.frames));
  S.view.clearSpikes();
  S.lastApplied = Math.max(0, Math.floor(S.playT - 8 * decayMs())) - 1;
  applyUpTo(S.playT);
}

// A failure while drawing must not stop the animation loop for good (the page would look frozen): show it once.
function reportDisplayError(e) {
  if (S.displayError) return;
  S.displayError = e;
  diagStep('display error', e.message);
  console.error(e);
  setStatus(`Display error, the replay stopped: ${e.message}`);
  S.playing = false;
}

let lastNow = performance.now(), lastMeter = 0;
function tick(now) {
  try { drawFrame(now); } catch (e) { reportDisplayError(e); }
  requestAnimationFrame(tick);
}

function drawFrame(now) {
  diagFrame(S.playT || 0);
  const dt = Math.min(100, now - lastNow);
  lastNow = now;
  const rec = S.rec;
  if (rec) {
    if (S.playing) {
      S.playT += dt * S.speed;
      S.buffering = false;
      if (S.playT > rec.frames) { S.playT = rec.frames; S.buffering = !rec.complete; }
      if (rec.complete && S.playT >= rec.durationMs) { S.playT = rec.durationMs; S.playing = false; }
    }
    applyUpTo(S.playT);
    // At the end of a finished run, every neuron that fired during it stays lit (fading in over 0.6 s).
    const atEnd = rec.complete && rec.counts && S.playT >= rec.durationMs - 0.5;
    if (atEnd && S.summaryFor !== rec) { S.view.setSummary(rec.counts, rec.durationMs); S.summaryFor = rec; }
    S.summaryMix = atEnd ? Math.min(1, (S.summaryMix || 0) + dt / 600) : 0;
    S.view.setSummaryMix(S.summaryMix);
    $('#legend-fire').textContent = atEnd ? 'fired during the run' : 'spiking';
    S.raster.update();
    S.raster.setTime(S.playT);
    $('#clock').textContent = `${Math.floor(S.playT)} / ${rec.durationMs} ms${S.buffering && S.playing ? ' · waiting for the simulation' : ''}${atEnd ? ' · lit: every neuron that fired' : ''}`;
    if (document.activeElement !== $('#scrub')) $('#scrub').value = Math.floor(S.playT);
    $('#play').textContent = S.playing ? '❚❚' : '▶';
    if (now - lastMeter > 60) { lastMeter = now; updateMeters(); }
  }
  S.view.setTime(S.playT, decayMs());
  S.view.render();
}

// Meters follow the replay (last 50 ms); once a finished run has played out they show the run summary.
function updateMeters() {
  const rec = S.rec;
  const atEnd = rec.complete && S.playT >= rec.durationMs - 0.5;
  if (atEnd && rec.report) {
    const r = rec.report;
    S.feelings.set(r.feelings.map(f => ({ key: f.key, value: f.value, tip: `${f.label}: ${f.about}. Run average ${f.value.toFixed(2)}.` })));
    S.behaviours.set(r.behaviours.map(b => ({ key: b.key, value: b.drive, tip: `${b.label}. ${b.evidence}` })));
    showMood(r.mood);
    showReadoutLabels(r.readouts.map(x => ({ key: x.key, value: x.drive })));
  } else {
    const live = rec.liveState(S.playT);
    S.feelings.set(live.feelings.map(f => ({ ...f, tip: `${f.label} over the last 50 ms of simulated time` })));
    S.behaviours.set(live.behaviours.map(b => ({ ...b, tip: `${b.label} over the last 50 ms of simulated time` })));
    if (!rec.complete || S.playing) { $('#mood').textContent = S.buffering ? 'computing…' : '…'; $('#mood').classList.add('pending'); }
    else if (rec.report) showMood(rec.report.mood);
    showReadoutLabels(live.readouts);
  }
}

// A readout's label shows while its own neurons fire at a drive of at least 0.15 (rate / reference rate).
function showReadoutLabels(readouts) {
  const on = new Set(readouts.filter(x => x.value >= 0.15).map(x => x.key));
  for (const l of S.view.labels) if (l.kind === 'readout') l.on = on.has(l.key);
}

function showMood(mood) {
  $('#mood').textContent = mood;
  $('#mood').classList.remove('pending');
}

function showReport(rec) {
  const r = rec.report;
  $('#brain-stats').innerHTML = '';
  $('#brain-stats').append(
    el('div', '', `${fmt(r.brain.downstream_neurons_fired)} neurons responded (${r.brain.percent_of_brain_fired}% of the brain)`),
    el('div', '', `${fmt(r.brain.total_spikes)} spikes · ${MODELS[r.model].label}`),
  );
  const rw = $('#runaway');
  rw.hidden = !r.runaway.detected;
  if (r.runaway.detected) rw.textContent = `Runaway activity: ${fmt(r.runaway.after_input_spikes_per_s)} spikes/s kept going after the input stopped. ${r.runaway.note}`;
  const ol = $('#top-types');
  ol.replaceChildren(...r.top_cell_types.map(t => {
    const li = el('li', '', `${t.cell_type} `);
    li.append(el('span', '', `${t.super_class || ''} · ${t.neurons_fired} fired · ${t.mean_rate_hz} Hz`));
    return li;
  }));
  // Labels: keep readouts that responded over the run.
  const strong = new Set(r.readouts.filter(x => x.drive >= 0.15).map(x => x.key));
  for (const l of S.view.labels) if (l.kind === 'readout' && !S.playing) l.on = strong.has(l.key);
}

/* ---------- transport ---------- */
$('#play').addEventListener('click', togglePlay);
function togglePlay() {
  const rec = S.rec;
  if (!rec) return;
  if (!S.playing && rec.complete && S.playT >= rec.durationMs - 0.5) seek(0);
  S.playing = !S.playing;
}
$('#scrub').addEventListener('input', e => { S.playing = false; seek(Number(e.target.value)); updateMeters(); });
$('#speed').addEventListener('change', e => { S.speed = Number(e.target.value); });
document.addEventListener('keydown', e => {
  if (e.code === 'Space' && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement?.tagName || '')) { e.preventDefault(); togglePlay(); }
});
document.querySelectorAll('.views button').forEach(b => b.addEventListener('click', () => S.view?.view(b.dataset.view)));

/* ---------- click to inspect ---------- */
let down = null;
$('#stage').addEventListener('pointerdown', e => { if (e.target.tagName === 'CANVAS') down = [e.clientX, e.clientY]; });
$('#stage').addEventListener('pointerup', e => {
  if (!down || !S.view) return;
  const moved = Math.hypot(e.clientX - down[0], e.clientY - down[1]);
  down = null;
  if (moved > 4) return;
  const i = S.view.pick(e.clientX, e.clientY);
  if (i < 0) closeInspector(); else inspect(i);
});

function inspect(i) {
  const N = S.neurons, d = N.meta.dict;
  S.selected = i;
  S.view.mark(i);
  const box = $('#inspector');
  box.hidden = false;
  box.replaceChildren();
  const h = el('h3', '', d.cell_type[N.cellType[i]] || 'unnamed neuron');
  const x = el('button', '', '×');
  x.type = 'button'; x.title = 'Close';
  x.addEventListener('click', closeInspector);
  h.append(x);
  const dl = el('dl');
  const row = (k, v) => { dl.append(el('dt', '', k), el('dd', '', v)); };
  row('class', [d.super_class[N.superClass[i]], d.cell_class[N.cellClass[i]], d.cell_sub_class[N.cellSubClass[i]]].filter(Boolean).join(' › ') || '—');
  row('side', d.side[N.side[i]] || '—');
  row('transmitter', `${d.top_nt[N.nt[i]] || '—'}${N.signFlip[i] ? ' (sign corrected from literature in the stabilized model)' : ''}`);
  const groups = [...S.groups.channels, ...S.groups.readouts].filter(g => g.idx.includes(i)).map(g => g.label);
  if (groups.length) row('group', groups.join(', '));
  const rec = S.rec;
  if (rec) {
    let c = 0;
    if (rec.counts) c = rec.counts[i];
    else for (let k = 0; k < rec.nSpikes; k++) if (rec.spikes[k] === i) c++;
    row('this run', `${c} spike${c === 1 ? '' : 's'} in ${rec.durationMs} ms`);
  }
  row('index', String(i));
  const rid = N.rootIds?.[i];
  if (rid) {
    const dd = el('dd');
    const a = el('a', '', rid);
    a.href = `https://codex.flywire.ai/app/cell_details?root_id=${rid}&data_version=783`;
    a.target = '_blank'; a.rel = 'noopener';
    dd.append(a);
    dl.append(el('dt', '', 'root id'), dd);
  }
  const acts = el('div', 'insp-actions');
  const one = el('button', '', 'Activate this neuron');
  one.type = 'button';
  one.title = 'Switch this neuron on directly (Poisson input at 150 Hz) and simulate the whole brain';
  one.addEventListener('click', () => activateOnly({ neurons: [i] }));
  acts.append(one);
  const type = cellTypeOf(N, i), t = type && findCellType(N, type);
  if (t && t.idx.length > 1) {
    const all = el('button', '', `Activate all ${fmt(t.idx.length)} ${type}`);
    all.type = 'button';
    all.title = `Switch on every ${type} neuron directly and simulate the whole brain`;
    all.addEventListener('click', () => activateOnly({ cell_type: type }));
    acts.append(all);
  }
  box.append(h, dl, acts);
}
function closeInspector() { $('#inspector').hidden = true; S.selected = -1; S.view?.mark(-1); }

/* ---------- tabs ---------- */
function showTab(name) {
  document.querySelectorAll('.tabs button').forEach(x => x.setAttribute('aria-selected', String(x.dataset.tab === name)));
  $('#tab-ask').hidden = name !== 'ask';
  $('#tab-manual').hidden = name !== 'manual';
}
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));

/* ---------- ask the fly (LLM encode -> simulate -> LLM decode) ---------- */
const chat = $('#chat');
function addMsg(kind) {
  const m = el('div', `msg ${kind}`);
  chat.append(m);
  chat.scrollTop = chat.scrollHeight;
  return m;
}
function addStep(msg, text, cls = '') {
  const s = el('div', `step ${cls}`, text);
  msg.append(s);
  chat.scrollTop = chat.scrollHeight;
  return s;
}
function chips(program) {
  const c = el('div', 'chips');
  if (!program.stimuli.length) c.append(el('span', 'chip none', 'no stimulus'));
  for (const s of program.stimuli) {
    const t = resolveStimulus(s, S.groups, S.neurons);
    const chip = el('span', `chip${t.kind === 'direct' ? ' direct' : ''}`, `${t.label}${t.kind === 'direct' ? ' · direct' : ''} · ${s.rate_hz} Hz · ${s.onset_ms}–${s.onset_ms + s.duration_ms} ms`);
    chip.title = t.kind === 'direct' ? `${t.idx.length} neuron${t.idx.length === 1 ? '' : 's'} switched on directly (not through a sense)` : `${t.idx.length} sensory neurons${t.about ? `: ${t.about}` : ''}`;
    c.append(chip);
  }
  return c;
}

document.querySelectorAll('.suggestions button').forEach(b => b.addEventListener('click', () => ask(b.textContent)));
$('#ask-form').addEventListener('submit', e => {
  e.preventDefault();
  const v = $('#ask-input').value.trim();
  if (v) { $('#ask-input').value = ''; ask(v); }
});
$('#ask-send').disabled = true;

async function ask(text) {
  if (S.busy) return;
  if (!sim.ready) { addStep(addMsg('fly'), 'The connectome is still loading; try again in a moment.'); return; }
  addMsg('user').textContent = text;
  const card = addMsg('fly');
  if (!settings.configured) {
    addStep(card, 'No LLM is connected, so nobody can translate words into fly senses. Connect any model (Claude, GPT, Gemini, a local Ollama…) or use "Stimulate by hand".');
    const b = el('button', 'link', 'Connect an LLM');
    b.type = 'button';
    b.addEventListener('click', () => settings.open());
    card.append(b);
    return;
  }
  const cfg = settings.current();
  S.busy = true;
  $('#ask-send').disabled = true;
  const cat = choosableSenses(sensoryCatalogue(S.neurons));
  let step = addStep(card, `Choosing which of ${cat.length} sensory neuron types would fire (${cfg.model})…`);
  diagStart(diagInfo('question'));
  try {
    // The LLM sees the ready-made senses and every sensory neuron type, and may only choose among them.
    const names = [...S.groups.channels.map(c => c.key), ...cat.map(e => e.name)];
    diagStep('asked the LLM for senses');
    const enc = await complete(cfg, { system: encodeSystem(channelList(S.groups), catalogueText(cat)), user: encodeUser(text, S.history), schema: encodeSchema(names) });
    diagStep('LLM chose senses', `${enc.text.length} chars`);
    const { program, warnings } = validateProgram(extractJson(enc.text), S.groups, S.neurons, { sensoryOnly: true });
    step.textContent = program.stimuli.length ? 'The fly senses:' : 'Nothing here is something a fly can sense.';
    card.append(chips(program));
    if (program.rationale) addStep(card, `LLM's reading: ${program.rationale}`);
    if (warnings.length) addStep(card, `Adjusted: ${warnings.join('; ')}`);

    step = addStep(card, `Simulating ${fmt(S.neurons.meta.n)} neurons for ${program.duration_ms} ms…`);
    const seed = 1 + Math.floor(Math.random() * 1e6);
    const done = await startRun(program, { seed, title: text });
    const r = done.report;
    step.textContent = `Simulated: ${fmt(r.brain.downstream_neurons_fired)} neurons responded · ${fmt(r.brain.total_spikes)} spikes.`;

    step = addStep(card, 'The fly is answering…');
    diagStep('asked the LLM for the answer');
    const dec = await complete(cfg, { system: DECODE_SYSTEM, user: decodeUser(text, r), schema: DECODE_SCHEMA });
    diagStep('LLM answered', `${dec.text.length} chars`);
    const reply = extractJson(dec.text);
    step.remove();
    const ans = el('div', 'answer', String(reply.answer || '(no answer)'));
    ans.append(el('span', 'mood-chip', r.mood));
    card.append(ans);
    if (Array.isArray(reply.evidence) && reply.evidence.length) {
      const ul = el('ul', 'evidence');
      for (const ev of reply.evidence.slice(0, 4)) ul.append(el('li', '', String(ev)));
      card.append(ul);
    }
    card.append(el('div', 'meta', `Words: ${enc.model}. Neurons: ${MODELS[done.model].label}, seed ${done.seed}. Mood from a fixed rule, not the LLM.`));
    S.history.push({ question: text, stimuli: program.stimuli });
  } catch (e) {
    diagStep('error', e.message);
    step.textContent = e.superseded ? 'Interrupted by a newer run.' : e.message;
    step.classList.add('err');
  } finally {
    diagFinish();
    S.busy = false;
    $('#ask-send').disabled = false;
    chat.scrollTop = chat.scrollHeight;
  }
}

/* ---------- stimulate by hand ---------- */
const sliders = new Map();
function buildManual(groups) {
  const box = $('#channels');
  box.replaceChildren();
  for (const c of groups.channels) {
    const wrap = el('div', 'channel');
    const id = `ch-${c.key}`;
    const lab = el('label', '', c.label);
    lab.htmlFor = id;
    lab.title = `${c.about} (${c.idx.length} neurons)`;
    const out = el('output', '', 'off');
    const input = el('input');
    Object.assign(input, { type: 'range', id, min: 0, max: LIMITS.maxRateHz, step: 10, value: 0 });
    input.addEventListener('input', () => sync(c.key));
    wrap.append(lab, out, input);
    box.append(wrap);
    sliders.set(c.key, { wrap, out, input });
  }
}
function sync(key) {
  const s = sliders.get(key), v = Number(s.input.value);
  s.out.textContent = v ? `${v} Hz` : 'off';
  s.wrap.classList.toggle('on', v > 0);
}
function setSliders(values) {
  for (const [k, s] of sliders) { s.input.value = values[k] || 0; sync(k); }
}
const PRESETS = {
  sugar: { sugar: 150 }, bitter: { bitter: 150 }, looming: { looming: 150 }, wind: { wind: 150 }, none: {},
};
document.querySelectorAll('.manual-presets button').forEach(b => b.addEventListener('click', () => {
  const p = b.dataset.preset;
  if (p === 'sugar+looming') {
    setSliders({});
    clearDirect();
    runManual({ stimuli: [{ channel: 'sugar', rate_hz: 150, onset_ms: 0, duration_ms: 400 }, { channel: 'looming', rate_hz: 150, onset_ms: 450, duration_ms: 300 }], duration_ms: 900 });
    return;
  }
  setSliders(PRESETS[p]);
  clearDirect();
  if (sim.ready) $('#m-run').click();
}));
let lastManual = null;
$('#m-run').addEventListener('click', () => {
  const dur = Math.max(50, Math.min(LIMITS.maxDurationMs - LIMITS.minTailMs, Number($('#m-dur').value) || 400));
  const stimuli = [...sliders].filter(([, s]) => Number(s.input.value) > 0)
    .map(([k, s]) => ({ channel: k, rate_hz: Number(s.input.value), onset_ms: 0, duration_ms: dur }));
  for (const d of direct) stimuli.push({ ...d.stim, rate_hz: Number(d.input.value), onset_ms: 0, duration_ms: dur });
  runManual({ stimuli, duration_ms: dur + 250 });
});
async function runManual(input) {
  if (!sim.ready) return;
  const { program, warnings } = validateProgram(input, S.groups, S.neurons);
  const seed = Math.max(1, Math.floor(Number($('#m-seed').value) || 1));
  const out = $('#m-out');
  const notes = () => warnings.length ? [el('div', 'step', `Adjusted: ${warnings.join('; ')}`)] : [];
  out.replaceChildren(chips(program), ...notes(), el('div', 'step', 'Simulating…'));
  $('#m-describe').hidden = true;
  diagStart(diagInfo('manual run'));
  try {
    const done = await startRun(program, { seed, title: 'manual' });
    const r = done.report;
    const top = [...r.behaviours].sort((a, b) => b.drive - a.drive)[0];
    out.replaceChildren(chips(program), ...notes(), el('div', 'step',
      `Mood: ${r.mood}. Strongest drive: ${top.label} ${top.drive.toFixed(2)}. ${fmt(r.brain.downstream_neurons_fired)} neurons responded.`));
    lastManual = { program, report: r };
    $('#m-describe').hidden = !settings.configured;
    out.scrollIntoView({ block: 'nearest' });
  } catch (e) {
    diagStep('error', e.message);
    out.replaceChildren(el('div', 'step err', e.superseded ? 'Interrupted by a newer run.' : e.message));
  } finally {
    diagFinish();
  }
}
$('#m-describe').addEventListener('click', async () => {
  if (!lastManual || !settings.configured) return;
  const out = $('#m-out');
  const step = el('div', 'step', 'Asking the LLM to voice the fly…');
  out.append(step);
  const what = lastManual.program.stimuli.map(s => {
    const t = resolveStimulus(s, S.groups, S.neurons);
    return t.kind === 'direct' ? `${t.label} switched on directly` : t.label;
  }).join(', ') || 'nothing';
  try {
    const dec = await complete(settings.current(), { system: DECODE_SYSTEM, user: decodeUser(`(No words. The experimenter applied: ${what}.)`, lastManual.report), schema: DECODE_SCHEMA });
    const reply = extractJson(dec.text);
    step.textContent = '';
    step.className = 'msg fly';
    step.append(el('div', 'answer', String(reply.answer || '')), el('div', 'meta', `Words: ${dec.model}`));
  } catch (e) {
    step.textContent = e.message;
    step.classList.add('err');
  }
});

/* ---------- direct activation: any cell type or neuron ---------- */
const direct = []; // { key, stim, wrap, input }
const dq = $('#d-q'), dres = $('#d-results');
dq.addEventListener('input', () => showMatches(dq.value));
dq.addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); dres.querySelector('button')?.click(); }
  if (e.key === 'Escape') { dq.value = ''; showMatches(''); }
});

function showMatches(q) {
  if (!S.neurons) return;
  const found = searchCellTypes(S.neurons, q, 8);
  dres.replaceChildren(...found.map(t => {
    const b = el('button', 'd-match');
    b.type = 'button';
    b.append(el('b', '', t.name), el('span', '', `${fmt(t.count)} neuron${t.count === 1 ? '' : 's'} · ${[t.super_class, t.cell_class].filter(Boolean).join(' › ')}${t.transmitter ? ` · ${t.transmitter}` : ''}`));
    b.addEventListener('click', () => { addDirect({ cell_type: t.name }); dq.value = ''; showMatches(''); dq.focus(); });
    return b;
  }));
  if (q.trim() && !found.length) dres.append(el('div', 'd-none', 'No cell type matches. Try a FlyWire name such as DNp01, PAM08 or KCg-m.'));
}

function addDirect(stim, rate = 150) {
  const t = resolveStimulus(stim, S.groups, S.neurons);
  if (direct.some(d => d.key === t.key)) return;
  const wrap = el('div', 'channel on direct');
  const id = `d-${direct.length}-${Date.now()}`;
  const lab = el('label', '', t.label);
  lab.htmlFor = id;
  lab.title = `${t.idx.length} neuron${t.idx.length === 1 ? '' : 's'}, switched on directly`;
  const out = el('output', '', `${rate} Hz`);
  const x = el('button', 'd-remove', '×');
  x.type = 'button'; x.title = `Remove ${t.label}`;
  const input = el('input');
  Object.assign(input, { type: 'range', id, min: 10, max: LIMITS.maxRateHz, step: 10, value: rate });
  input.addEventListener('input', () => { out.textContent = `${input.value} Hz`; });
  const d = { key: t.key, stim, wrap, input };
  x.addEventListener('click', () => { wrap.remove(); direct.splice(direct.indexOf(d), 1); syncDirect(); });
  wrap.append(lab, out, x, input);
  $('#d-targets').append(wrap);
  direct.push(d);
  syncDirect();
}
function clearDirect() { for (const d of direct) d.wrap.remove(); direct.length = 0; syncDirect(); }
function syncDirect() { $('#d-targets').hidden = !direct.length; }

// From the inspector: run just this target.
function activateOnly(stim) {
  if (!sim.ready) return;
  showTab('manual');
  setSliders({});
  clearDirect();
  addDirect(stim);
  $('#m-run').click();
  $('#m-out').scrollIntoView({ block: 'nearest' }); // the target and its result sit below the sense sliders
}

/* ---------- local server: live runs from MCP / REST agents ---------- */
async function detectServer() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    const j = await res.json();
    if (j.app !== 'flybrain') return;
  } catch { return; }
  S.server = true;
  settings.setServerAvailable(true);
  refreshLlmPill();
  connectLive();
}
settings.setServerAvailable(false);

function connectLive() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`);
  const badge = $('#live-badge');
  ws.onopen = () => { badge.hidden = false; $('#live-label').textContent = 'Live: agents can drive this brain'; };
  ws.onclose = () => { $('#live-label').textContent = 'Live: reconnecting…'; setTimeout(connectLive, 3000); };
  ws.onmessage = e => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'run') playServerRun(m).catch(err => console.error(err));
  };
}

async function playServerRun(m) {
  if (!S.groups) return;
  const badge = $('#live-badge');
  badge.classList.remove('flash'); void badge.offsetWidth; badge.classList.add('flash');
  const card = addMsg('agent');
  card.append(el('div', 'step', `An agent (${m.source}) stimulated the fly:`), chips(m.program));
  const res = await fetch(`/api/runs/${encodeURIComponent(m.id)}/spikes`);
  if (!res.ok) { addStep(card, `Could not fetch its spikes (HTTP ${res.status}).`, 'err'); return; }
  const buf = await res.arrayBuffer();
  const h = new Uint32Array(buf, 0, 4);
  if (h[0] !== 0x31524246) { addStep(card, 'Unexpected spike format.', 'err'); return; }
  const frames = h[1], n = h[2];
  const offsets = new Uint32Array(buf, 16, frames + 1);
  const spikes = new Int32Array(buf, 16 + 4 * (frames + 1), n);
  const model = MODELS[m.model] ? m.model : DEFAULT_MODEL;
  const rec = new Recording({ program: m.program, groups: S.groups, model, n: S.neurons.meta.n, neurons: S.neurons, source: m.source });
  rec.ingest({ fromFrame: 0, offsets, spikes });
  const counts = new Uint32Array(S.neurons.meta.n);
  for (let k = 0; k < spikes.length; k++) counts[spikes[k]]++;
  rec.finish({ report: m.report, counts });
  showRecording(rec);
  showReport(rec);
  setStatus(`agent run · ${MODELS[model].label}`);
  addStep(card, `Mood: ${m.report.mood}. ${fmt(m.report.brain.downstream_neurons_fired)} neurons responded.`);
}
detectServer();

/* ---------- about ---------- */
$('#about-link').addEventListener('click', e => { e.preventDefault(); openAbout(); });
function openAbout() {
  const b = $('#about-body');
  const mcp = location.port === '8787' ? `${location.origin}/mcp` : 'http://127.0.0.1:8787/mcp';
  b.innerHTML = `
    <h3>The brain</h3>
    <p>The complete adult <i>Drosophila</i> brain connectome from FlyWire (v783): 138,639 neurons and 54.5 million synapses, simulated with the leaky integrate-and-fire model of Shiu et al. (2024): every neuron integrates its synaptic input and spikes at threshold; each synapse adds a fixed voltage step with a sign set by the presynaptic neuron's transmitter. Sensory inputs are driven as Poisson spike trains.</p>
    <h3>The model versions</h3>
    ${Object.values(MODELS).map(m => `<p><b>${m.label}.</b> ${m.about}</p>`).join('')}
    <h3>How an answer is made</h3>
    <p>1. Your LLM gets every sensory neuron type in the connectome and decides which would fire, and how strongly, if your words really happened to the fly (or none). 2. The simulation runs in your browser. 3. A report is measured from the spikes: firing of feeding, escape, grooming and walking neurons, reward and punishment dopamine neurons, octopamine neurons. The mood word is a fixed rule over that report. 4. Your LLM writes the fly's reply from the report alone.</p>
    <h3>Use it from any agent (MCP)</h3>
    <p>Run <code>npm run serve</code>, then add <code>${mcp}</code> as a Streamable HTTP MCP server, e.g. <code>claude mcp add --transport http flybrain ${mcp}</code>. Runs that agents start appear here live.</p>
    <h3>Sources</h3>
    <p>Dorkenwald et al. 2024, Neuronal wiring diagram of an adult brain, <i>Nature</i>. Schlegel et al. 2024, Whole-brain annotation and multi-connectome cell typing of <i>Drosophila</i>, <i>Nature</i>. Shiu et al. 2024, A <i>Drosophila</i> computational brain model reveals sensorimotor processing, <i>Nature</i> (<a href="https://github.com/philshiu/Drosophila_brain_model" target="_blank" rel="noopener">code</a>). FlyWire data are shared for non-commercial use; see <a href="https://flywire.ai" target="_blank" rel="noopener">flywire.ai</a> for the terms.</p>`;
  $('#about').showModal();
}
