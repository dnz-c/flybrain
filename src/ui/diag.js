// Freeze diagnostics. While a question or run is in progress, a record of what happened is saved to localStorage
// every 250 ms: which steps were reached, whether timers (the page's main thread) and animation frames (the browser
// painting) were still running, long main-thread blocks, and lost GPU contexts. If the page freezes, the next load
// shows the record. No DevTools needed (opening DevTools changes how Chrome schedules the page).
const KEY = 'flybrain.diag';
let rec = null, timer = null, lastRaf = 0, rafs = 0, playT = 0;
const rel = t => Math.round(t - rec.started);

function save() { try { localStorage.setItem(KEY, JSON.stringify(rec)); } catch { /* storage full or blocked */ } }

function beat() {
  if (!rec) return;
  rec.timers_until_ms = rel(Date.now());
  rec.frames_until_ms = lastRaf ? rel(lastRaf) : null;
  rec.frames = rafs;
  rec.replay_ms = Math.round(playT);
  save();
}

export function diagStart(info) {
  rec = { started: Date.now(), info, steps: [], long_tasks: [], timers_until_ms: 0, frames_until_ms: null, frames: 0, sim_ms: 0, replay_ms: 0, finished: false };
  rafs = 0; lastRaf = 0;
  diagStep('start');
  if (!timer) timer = setInterval(beat, 250);
}

export function diagStep(name, detail) {
  if (!rec) return;
  rec.steps.push(detail === undefined ? [rel(Date.now()), name] : [rel(Date.now()), name, String(detail).slice(0, 200)]);
  beat();
}

export function diagFrame(t) { lastRaf = Date.now(); rafs++; playT = t; }
export function diagSim(ms) { if (rec) rec.sim_ms = ms; }

export function diagFinish() {
  if (!rec) return;
  diagStep('finished');
  rec.finished = true;
  save();
  rec = null;
}

// Main-thread blocks over 100 ms, with the script Chrome blames (Long Animation Frames API, Chrome 123+).
export function watchLongTasks() {
  const add = e => {
    if (!rec || e.duration < 100) return;
    const s = e.scripts?.[0];
    rec.long_tasks.push([rel(performance.timeOrigin + e.startTime), Math.round(e.duration), s ? `${s.invoker || ''} ${s.sourceFunctionName || ''} ${(s.sourceURL || '').split('/').pop()}:${s.sourceCharPosition ?? ''}`.trim() : e.entryType]);
    if (rec.long_tasks.length > 20) rec.long_tasks.shift();
  };
  for (const type of ['long-animation-frame', 'longtask']) {
    try { new PerformanceObserver(l => l.getEntries().forEach(add)).observe({ type, buffered: false }); break; } catch { /* unsupported */ }
  }
}

// If the last record never finished, show what it says.
export function showPreviousFreeze() {
  let r;
  try { r = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return; }
  if (!r || r.finished) return;
  const gap = s => `${(s / 1000).toFixed(1)} s`;
  const sinceTimers = Date.now() - (r.started + r.timers_until_ms);
  const lines = [
    `The last ${r.info?.kind || 'run'} did not finish (model ${r.info?.model}, replay speed ${r.info?.speed}×).`,
    `Steps: ${r.steps.map(([t, n, d]) => `${gap(t)} ${n}${d ? ` (${d})` : ''}`).join(' → ')}`,
    `Page code (timers) ran until ${gap(r.timers_until_ms)}, which was ${gap(sinceTimers)} before this page loaded.`,
    `Painting (animation frames) stopped at ${r.frames_until_ms == null ? 'never started' : gap(r.frames_until_ms)} after ${r.frames} frames.`,
    `Simulation reached ${r.sim_ms} ms; replay was at ${r.replay_ms} ms.`,
    `Long main-thread blocks: ${r.long_tasks.length ? r.long_tasks.map(([t, d, w]) => `${d} ms at ${gap(t)} [${w}]`).join('; ') : 'none over 100 ms'}`,
    `Browser: ${r.info?.ua} · GPU: ${r.info?.gpu} · ${r.info?.screen}`,
  ];
  const box = document.createElement('div');
  box.className = 'diag-panel';
  box.innerHTML = '<b>Freeze report</b><pre></pre><div class="diag-actions"><button type="button" data-a="copy">Copy</button><button type="button" data-a="close">Dismiss</button></div>';
  box.querySelector('pre').textContent = lines.join('\n');
  box.addEventListener('click', e => {
    const a = e.target.dataset?.a;
    if (a === 'copy') navigator.clipboard?.writeText(`${lines.join('\n')}\n\n${JSON.stringify(r)}`).then(() => { e.target.textContent = 'Copied'; });
    if (a === 'close') { box.remove(); localStorage.removeItem(KEY); }
  });
  document.body.append(box);
}
