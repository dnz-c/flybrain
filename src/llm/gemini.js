// Google Gemini through its native REST API (generateContent). Plain fetch; browser and Node.

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const trimBase = b => String(b || BASE).replace(/\/+$/, '');

async function readError(res) {
  let body = '';
  try { body = await res.text(); } catch { /* ignore */ }
  try { body = JSON.parse(body).error?.message || body; } catch { /* not JSON */ }
  return `${res.status}${body ? `: ${String(body).slice(0, 300)}` : ''}`;
}

export async function geminiComplete(cfg, { system, user, signal }) {
  const model = String(cfg.model || '').replace(/^models\//, '');
  const url = `${trimBase(cfg.baseUrl)}/models/${encodeURIComponent(model)}:generateContent`;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: { responseMimeType: 'application/json' },
  };
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey || '' }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error(`Could not reach Gemini (${e.message}).`);
  }
  if (!res.ok) throw new Error(`Gemini error ${await readError(res)}`);
  const j = await res.json();
  const cand = j.candidates?.[0];
  if (!cand) throw new Error(`Gemini returned no answer${j.promptFeedback?.blockReason ? ` (blocked: ${j.promptFeedback.blockReason})` : ''}.`);
  const text = (cand.content?.parts || []).map(p => p.text || '').join('');
  return { text, model, usage: { input: j.usageMetadata?.promptTokenCount, output: j.usageMetadata?.candidatesTokenCount } };
}

export async function geminiModels(cfg) {
  const res = await fetch(`${trimBase(cfg.baseUrl)}/models?pageSize=200`, { headers: { 'x-goog-api-key': cfg.apiKey || '' } });
  if (!res.ok) throw new Error(`Listing Gemini models failed: ${await readError(res)}`);
  const j = await res.json();
  return (j.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, ''))
    .sort();
}
