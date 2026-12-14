// Claude through the official Anthropic SDK. Runs in the browser (the user's own key, sent only to
// api.anthropic.com) and in Node (the local server's proxy route), so the same code serves both.

// Models that take the server-side refusal fallback ("default" routes by refusal category).
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

let sdk;
async function loadSdk() {
  sdk ??= (await import('@anthropic-ai/sdk')).default;
  return sdk;
}

// claude-<family>-<major>[-<minor>][-<yyyymmdd>]
function version(model) {
  const m = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model || '');
  return m ? { family: m[1], v: Number(m[2]) + Number(m[3] || 0) / 10 } : null;
}
// effort: Opus 4.5+, Sonnet/Haiku 4.6+ (it errors on Sonnet 4.5 and Haiku 4.5); structured output: 4.5+.
const supportsEffort = m => { const x = version(m); return !!x && (x.family === 'opus' ? x.v >= 4.5 : x.v >= 4.6); };
const supportsFormat = m => { const x = version(m); return !!x && x.v >= 4.5; };

function client(Anthropic, cfg) {
  return new Anthropic({
    apiKey: cfg.apiKey,
    baseURL: cfg.baseUrl || undefined,
    // The key is the user's own, typed into this page and sent only to the endpoint they chose.
    dangerouslyAllowBrowser: true,
  });
}

export async function anthropicComplete(cfg, { system, user, schema, signal }) {
  const Anthropic = await loadSdk();
  const api = client(Anthropic, cfg);
  const params = {
    model: cfg.model,
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content: user }],
  };
  const output = {};
  if (cfg.effort && cfg.effort !== 'default' && supportsEffort(cfg.model)) output.effort = cfg.effort;
  if (schema && supportsFormat(cfg.model)) output.format = { type: 'json_schema', schema };
  if (Object.keys(output).length) params.output_config = output;

  let msg;
  try {
    msg = FALLBACK_MODELS.has(cfg.model)
      ? await api.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
      : await api.messages.create(params, { signal });
  } catch (e) {
    throw explain(Anthropic, e);
  }
  if (msg.stop_reason === 'refusal') {
    throw new Error(`Claude declined this request${msg.stop_details?.category ? ` (${msg.stop_details.category})` : ''}.`);
  }
  if (msg.stop_reason === 'max_tokens') throw new Error('Claude ran out of output tokens before finishing the JSON.');
  const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('');
  return { text, model: msg.model, usage: { input: msg.usage?.input_tokens, output: msg.usage?.output_tokens } };
}

export async function anthropicModels(cfg) {
  const Anthropic = await loadSdk();
  const api = client(Anthropic, cfg);
  const ids = [];
  try {
    for await (const m of api.models.list()) ids.push(m.id);
  } catch (e) {
    throw explain(Anthropic, e);
  }
  return ids;
}

function explain(Anthropic, e) {
  if (e instanceof Anthropic.AuthenticationError) return new Error('Anthropic rejected the API key.');
  if (e instanceof Anthropic.PermissionDeniedError) return new Error(`This key can't use that model or feature: ${e.message}`);
  if (e instanceof Anthropic.NotFoundError) return new Error(`Model not found: ${e.message}`);
  if (e instanceof Anthropic.RateLimitError) return new Error('Anthropic rate limit hit; wait a moment and try again.');
  if (e instanceof Anthropic.BadRequestError) return new Error(`Anthropic refused the request: ${e.message}`);
  if (e instanceof Anthropic.APIConnectionError) return new Error(`Could not reach the Anthropic API: ${e.message}`);
  if (e instanceof Anthropic.APIError) return new Error(`Anthropic API error ${e.status ?? ''}: ${e.message}`);
  return e;
}
