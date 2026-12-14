// LLM settings: provider preset, endpoint, model, key. The key stays in memory unless "remember" is ticked,
// and is only ever sent to the endpoint chosen here (or to the local FlyBrain server when routing via it).
import { PRESETS, EFFORTS, listModels } from '../llm/providers.js';

const STORE = 'flybrain.llm.v1';

export class LlmSettings extends EventTarget {
  constructor(dialog) {
    super();
    this.dialog = dialog;
    this.serverAvailable = false;
    this.cfg = this.restore();
    this.f = Object.fromEntries([...dialog.querySelectorAll('[name]')].map(el => [el.name, el]));
    this.f.preset.replaceChildren(...PRESETS.map(p => new Option(p.label, p.id)));
    this.f.effort.replaceChildren(...EFFORTS.map(e => new Option(e === 'default' ? 'model default' : e, e)));
    this.f.preset.addEventListener('change', () => this.applyPreset(this.f.preset.value, true));
    dialog.querySelector('[data-act=list]').addEventListener('click', () => this.list());
    this.f.modelPick.addEventListener('change', () => { if (this.f.modelPick.value) this.f.model.value = this.f.modelPick.value; });
    this.f.model.addEventListener('input', () => this.syncPick());
    dialog.querySelector('[data-act=save]').addEventListener('click', e => { e.preventDefault(); this.save(); });
    dialog.querySelector('[data-act=clear]').addEventListener('click', e => { e.preventDefault(); this.clear(); });
    dialog.querySelector('[data-act=cancel]').addEventListener('click', () => dialog.close());
  }

  restore() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE) || 'null');
      if (s && PRESETS.some(p => p.id === s.preset)) return s;
    } catch { /* ignore */ }
    return null;
  }

  get configured() { return !!(this.cfg?.model && (this.cfg.apiKey || !this.preset(this.cfg.preset)?.needsKey || this.cfg.viaServer)); }

  preset(id) { return PRESETS.find(p => p.id === id); }

  // The config handed to the LLM adapters.
  current() {
    const c = this.cfg;
    if (!c) return null;
    const p = this.preset(c.preset);
    return { kind: p.kind, label: p.label, baseUrl: c.baseUrl, model: c.model, apiKey: c.apiKey, jsonMode: p.jsonMode, effort: c.effort, viaServer: c.viaServer && this.serverAvailable };
  }

  describe() {
    if (!this.cfg?.model) return 'No LLM set';
    return `${this.preset(this.cfg.preset).label} · ${this.cfg.model}${this.cfg.viaServer && this.serverAvailable ? ' · via local server' : ''}`;
  }

  setServerAvailable(ok) {
    this.serverAvailable = ok;
    this.f.viaServer.disabled = !ok;
    this.dialog.querySelector('.via-note').textContent = ok
      ? 'The local FlyBrain server makes the call for you, which avoids CORS limits (useful for Ollama and LM Studio).'
      : 'Available when this page is served by "npm run serve".';
  }

  open() {
    const c = this.cfg || { preset: 'anthropic' };
    this.f.preset.value = c.preset;
    this.applyPreset(c.preset, !this.cfg);
    if (this.cfg) {
      this.f.baseUrl.value = c.baseUrl || '';
      this.f.model.value = c.model || '';
      this.f.apiKey.value = c.apiKey || '';
      this.f.remember.checked = !!c.remember;
      this.f.viaServer.checked = !!c.viaServer;
      this.f.effort.value = c.effort || 'low';
    }
    this.status('');
    this.dialog.showModal();
  }

  applyPreset(id, fill) {
    const p = this.preset(id);
    this.resetPick();
    if (fill) {
      this.f.baseUrl.value = p.baseUrl;
      this.f.model.value = p.model || '';
      this.f.effort.value = 'low';
    }
    this.dialog.querySelector('.preset-note').textContent = p.note || '';
    this.f.apiKey.placeholder = p.needsKey ? 'required' : 'usually not needed';
    this.f.baseUrl.placeholder = p.kind === 'anthropic' ? 'https://api.anthropic.com (default)' : 'https://…/v1';
    this.dialog.querySelector('.effort-row').hidden = p.kind !== 'anthropic';
  }

  read() {
    const p = this.preset(this.f.preset.value);
    return {
      preset: p.id,
      baseUrl: this.f.baseUrl.value.trim(),
      model: this.f.model.value.trim(),
      apiKey: this.f.apiKey.value.trim(),
      remember: this.f.remember.checked,
      viaServer: this.f.viaServer.checked,
      effort: this.f.effort.value,
    };
  }

  async list() {
    const c = this.read();
    const p = this.preset(c.preset);
    this.status('Listing models…');
    try {
      const ids = await listModels({ kind: p.kind, baseUrl: c.baseUrl, apiKey: c.apiKey, viaServer: c.viaServer && this.serverAvailable });
      if (!ids.length) { this.resetPick(); this.status('The provider returned no models. Type a model id instead.', true); return; }
      const pick = this.f.modelPick;
      pick.replaceChildren(new Option(`Choose one of ${ids.length} models…`, ''), ...ids.map(id => new Option(id, id)));
      pick.hidden = false;
      this.syncPick();
      this.status(`${ids.length} models found. Choose one from the list, or type any id.`);
    } catch (e) {
      this.status(e.message, true);
    }
  }

  // Select the typed model in the dropdown when it is one of the listed ones.
  syncPick() {
    const pick = this.f.modelPick, v = this.f.model.value.trim();
    pick.value = [...pick.options].some(o => o.value === v) ? v : '';
  }

  resetPick() {
    this.f.modelPick.replaceChildren();
    this.f.modelPick.hidden = true;
  }

  save() {
    const c = this.read();
    if (!c.model) { this.status('Choose a model first.', true); return; }
    if (this.preset(c.preset).kind === 'openai' && !c.baseUrl) { this.status('This provider needs a base URL.', true); return; }
    this.cfg = c;
    const stored = { ...c };
    if (!c.remember) delete stored.apiKey;
    localStorage.setItem(STORE, JSON.stringify(stored));
    this.dialog.close();
    this.dispatchEvent(new Event('change'));
  }

  clear() {
    localStorage.removeItem(STORE);
    this.cfg = null;
    for (const k of ['baseUrl', 'model', 'apiKey']) this.f[k].value = '';
    this.status('Cleared. Nothing is stored in this browser now.');
    this.dispatchEvent(new Event('change'));
  }

  status(text, error = false) {
    const el = this.dialog.querySelector('.status');
    el.textContent = text;
    el.classList.toggle('error', error);
  }
}
