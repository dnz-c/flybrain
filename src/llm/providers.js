// One interface over every LLM: complete(cfg, {system, user, schema, signal}) -> {text, model, usage}.
// cfg = {kind, baseUrl, model, apiKey, jsonMode?, effort?, viaServer?}
import { anthropicComplete, anthropicModels } from './anthropic.js';
import { openaiComplete, openaiModels } from './openai-compat.js';
import { geminiComplete, geminiModels } from './gemini.js';

// Presets only fill in a base URL and JSON mode; the model is chosen from "List models" or typed in.
export const PRESETS = [
  { id: 'anthropic', label: 'Anthropic (Claude)', kind: 'anthropic', baseUrl: '', model: 'claude-opus-5-5', needsKey: true },
  { id: 'openai', label: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', jsonMode: 'json_schema', needsKey: true },
  { id: 'gemini', label: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', needsKey: true },
  { id: 'openrouter', label: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', jsonMode: 'json_object', needsKey: true },
  { id: 'groq', label: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', jsonMode: 'json_object', needsKey: true },
  { id: 'together', label: 'Together AI', kind: 'openai', baseUrl: 'https://api.together.xyz/v1', jsonMode: 'json_object', needsKey: true },
  { id: 'deepseek', label: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', jsonMode: 'json_object', needsKey: true },
  { id: 'mistral', label: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', jsonMode: 'json_object', needsKey: true },
  { id: 'ollama', label: 'Ollama (local)', kind: 'openai', baseUrl: 'http://localhost:11434/v1', jsonMode: 'json_object', needsKey: false, note: 'Start Ollama with OLLAMA_ORIGINS set to this page\'s origin, or tick "route via local server".' },
  { id: 'lmstudio', label: 'LM Studio (local)', kind: 'openai', baseUrl: 'http://localhost:1234/v1', jsonMode: 'json_schema', needsKey: false, note: 'Enable CORS in LM Studio\'s server settings, or route via the local server.' },
  { id: 'llamacpp', label: 'llama.cpp server', kind: 'openai', baseUrl: 'http://localhost:8080/v1', jsonMode: 'json_object', needsKey: false },
  { id: 'vllm', label: 'vLLM', kind: 'openai', baseUrl: 'http://localhost:8000/v1', jsonMode: 'json_object', needsKey: false },
  { id: 'custom', label: 'Other OpenAI-compatible', kind: 'openai', baseUrl: '', jsonMode: 'none', needsKey: false },
];

export const EFFORTS = ['default', 'low', 'medium', 'high'];

const ADAPTERS = {
  anthropic: { complete: anthropicComplete, models: anthropicModels },
  openai: { complete: openaiComplete, models: openaiModels },
  gemini: { complete: geminiComplete, models: geminiModels },
};

// Only what an adapter needs crosses to the local server (never the "remember" flag etc.).
const wire = cfg => ({ kind: cfg.kind, baseUrl: cfg.baseUrl, model: cfg.model, apiKey: cfg.apiKey, jsonMode: cfg.jsonMode, effort: cfg.effort, label: cfg.label });

export async function complete(cfg, req) {
  if (!cfg?.model) throw new Error('No model chosen: open LLM settings and pick one.');
  if (cfg.viaServer) return serverCall('complete', cfg, req);
  const a = ADAPTERS[cfg.kind];
  if (!a) throw new Error(`Unknown provider kind "${cfg.kind}".`);
  return a.complete(cfg, req);
}

export async function listModels(cfg) {
  if (cfg.viaServer) return (await serverCall('models', cfg, {})).models;
  const a = ADAPTERS[cfg.kind];
  if (!a) throw new Error(`Unknown provider kind "${cfg.kind}".`);
  return a.models(cfg);
}

async function serverCall(op, cfg, req) {
  const res = await fetch('/api/llm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, cfg: wire(cfg), req: { system: req.system, user: req.user, schema: req.schema } }),
    signal: req.signal,
  }).catch(e => { throw new Error(`The local FlyBrain server isn't reachable (${e.message}). Run "npm run serve" or untick "route via local server".`); });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `local server error ${res.status}`);
  return j;
}

// Server side of the proxy: same adapters, no CORS.
export async function handleProxy({ op, cfg, req }) {
  const a = ADAPTERS[cfg?.kind];
  if (!a) throw new Error(`Unknown provider kind "${cfg?.kind}".`);
  if (op === 'models') return { models: await a.models(cfg) };
  if (op === 'complete') return a.complete(cfg, req || {});
  throw new Error(`unknown op "${op}"`);
}
