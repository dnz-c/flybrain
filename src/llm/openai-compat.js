// Any server that speaks the OpenAI chat-completions API: OpenAI, OpenRouter, Groq, Together, DeepSeek,
// Mistral, Ollama, LM Studio, llama.cpp, vLLM... Plain fetch, so it runs in the browser and in Node.

const trimBase = b => String(b || '').replace(/\/+$/, '');

function headers(cfg) {
  const h = { 'content-type': 'application/json' };
  if (cfg.apiKey) h.authorization = `Bearer ${cfg.apiKey}`;
  if (cfg.extraHeaders) Object.assign(h, cfg.extraHeaders);
  return h;
}

async function readError(res) {
  let body = '';
  try { body = await res.text(); } catch { /* ignore */ }
  try { const j = JSON.parse(body); body = j.error?.message || j.message || j.detail || body; } catch { /* not JSON */ }
  return `${res.status} ${res.statusText}${body ? `: ${String(body).slice(0, 300)}` : ''}`;
}

function responseFormat(mode, schema) {
  if (mode === 'json_schema' && schema) return { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema } };
  if (mode === 'json_object' || mode === 'json_schema') return { type: 'json_object' };
  return undefined;
}

export async function openaiComplete(cfg, { system, user, schema, signal }) {
  const url = `${trimBase(cfg.baseUrl)}/chat/completions`;
  const body = { model: cfg.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
  const rf = responseFormat(cfg.jsonMode, schema);
  if (rf) body.response_format = rf;

  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: headers(cfg), body: JSON.stringify(body), signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    const hint = typeof window === 'undefined' ? 'Is it running?' : 'If this is a local server, allow this page\'s origin (CORS) or tick "route via local server".';
    throw new Error(`Could not reach ${url} (${e.message}). ${hint}`);
  }
  // Some servers reject response_format; retry once without it and rely on the prompt + tolerant parsing.
  if (!res.ok && rf && (res.status === 400 || res.status === 422)) {
    delete body.response_format;
    res = await fetch(url, { method: 'POST', headers: headers(cfg), body: JSON.stringify(body), signal });
  }
  if (!res.ok) throw new Error(`${cfg.label || 'LLM'} error ${await readError(res)}`);
  const j = await res.json();
  const choice = j.choices?.[0];
  if (!choice) throw new Error('The model returned no choices.');
  const text = typeof choice.message?.content === 'string'
    ? choice.message.content
    : (choice.message?.content || []).map(p => p.text || '').join('');
  if (choice.finish_reason === 'length' && !text.includes('}')) throw new Error('The model ran out of tokens before finishing the JSON.');
  return { text, model: j.model || cfg.model, usage: { input: j.usage?.prompt_tokens, output: j.usage?.completion_tokens } };
}

export async function openaiModels(cfg) {
  const url = `${trimBase(cfg.baseUrl)}/models`;
  let res;
  try {
    res = await fetch(url, { headers: headers(cfg) });
  } catch (e) {
    throw new Error(`Could not reach ${url} (${e.message}).`);
  }
  if (!res.ok) throw new Error(`Listing models failed: ${await readError(res)}`);
  const j = await res.json();
  const list = Array.isArray(j) ? j : j.data || j.models || [];
  const ids = [...new Set(list.map(m => m.id || m.name || m.model).filter(Boolean))].sort();
  const chat = ids.filter(id => !NOT_CHAT.test(id));
  return chat.length ? chat : ids;
}

// Model ids that can't answer a chat completion (embeddings, speech, images, moderation, legacy completions).
export const NOT_CHAT = /embed|whisper|tts|transcribe|realtime|audio|dall-e|image|sora|moderation|davinci|babbage/i;
