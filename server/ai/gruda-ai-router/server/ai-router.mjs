// server/ai-router.mjs
// Central AI router for Grudge Studio: Legion first (ai.grudge-studio.com), Puter as a server-side backup,
// cost tiers, a fallback chain, timeouts, request limits and usage counts. Mounted at /api/ai by server/routes.ts.
//
//   POST /api/ai/chat    { messages, model?, tier?, page?, maxTokens?, imageUrl? } -> { ok, text, modelUsed, costTier, usage, tried, ms }
//   GET  /api/ai/models  Legion's live model list, the tiers as served, whether the Puter backup is set
//   GET  /api/ai/health  Legion reachable, its version and latency
//   GET  /api/ai/usage   calls, failures and fallbacks since this process started, per page and per model

import express from 'express';
import rateLimit from 'express-rate-limit';

const router = express.Router();

router.use(rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.AI_ROUTER_RATE_PER_MIN) || 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'rate_limited' },
}));

// --- Config (env) ---
const LEGION_BASE = (process.env.LEGION_AI_URL || 'https://ai.grudge-studio.com').replace(/\/+$/, '');
const PUTER_BACKUP_TOKEN = process.env.PUTER_BACKUP_TOKEN || process.env.PUTER_DEPLOYER_TOKEN || ''; // never commit
const CHAT_TIMEOUT_MS = Number(process.env.AI_ROUTER_TIMEOUT_MS) || 30_000;   // per provider attempt
const MAX_TOKENS_CAP = Number(process.env.AI_ROUTER_MAX_TOKENS) || 2048;
const MAX_MESSAGES = 60;
const MAX_CHARS = 60_000;
const MAX_ATTEMPTS = 4;
const MODELS_TTL_MS = 5 * 60_000;

// --- Model tiers, cheapest first, named as Legion serves them (GET /v1/models). Each tier is a fallback chain. ---
const TIERS = {
  free:     ['legion:@cf/meta/llama-3.1-8b-instruct-fast', 'legion:llama-3.3-70b-versatile'],
  cheap:    ['legion:google/gemini-3.5-flash', 'legion:llama-3.3-70b-versatile', 'legion:@cf/meta/llama-3.1-8b-instruct-fast'],
  balanced: ['legion:@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'legion:google/gemini-3.5-flash', 'legion:llama-3.3-70b-versatile'],
  premium:  ['legion:claude-fable-5-1', 'legion:gpt-6-astra', 'legion:google/gemini-3.5-flash'],
};
// Names older pages still send: kept working by pointing them at what Legion serves now.
const LEGACY = {
  'llama-3.1-8b': '@cf/meta/llama-3.1-8b-instruct-fast',
  'phi-3-mini': '@cf/meta/llama-3.1-8b-instruct-fast',
  'gpt-4o-mini': 'google/gemini-3.5-flash',
  'gemini-1.5-flash': 'google/gemini-3.5-flash',
  'gpt-4o': '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  'claude-3-haiku': 'google/gemini-3.5-flash',
  'gpt-4-turbo': 'gpt-6-astra',
  'claude-3-opus': 'claude-fable-5-1',
};
const VISION = ['puter:gpt-4o', 'legion:google/gemini-3.5-flash'];

// --- Legion's live model list, cached ---
let modelsCache = { at: 0, ids: null, list: [], error: null, version: null };
async function legionModels({ fresh = false } = {}) {
  if (!fresh && Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache;
  try {
    const r = await fetch(`${LEGION_BASE}/v1/models`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error(`legion_models_${r.status}`);
    const j = await r.json();
    const list = (j.models || []).map((m) => ({ id: m.id, provider: m.provider, capability: m.capability, configured: m.configured !== false, default: !!m.default }));
    const ids = new Set(list.filter((m) => m.configured && (m.capability || 'chat') === 'chat').map((m) => m.id));
    modelsCache = { at: Date.now(), ids, list, error: null, version: j.version || null };
  } catch (e) {
    // Keep the last good list; with none, chains are not filtered (Legion decides).
    modelsCache = { ...modelsCache, at: Date.now(), error: String(e.message || e) };
  }
  return modelsCache;
}

function legionName(model) {
  const bare = model.replace(/^legion:/, '');
  return LEGACY[bare] || bare;
}

// The ordered list of models one request tries.
function chainFor({ requested, tier, imageUrl }) {
  const t = TIERS[tier] ? tier : 'cheap';
  if (imageUrl) return { tier: 'balanced', chain: requested && /^(puter|legion):/.test(requested) ? [requested, ...VISION.filter((m) => m !== requested)] : [...VISION] };
  if (requested && TIERS[requested]) return { tier: requested, chain: [...TIERS[requested]] };
  const chain = [];
  if (requested && requested !== 'auto') chain.push(/^(puter|legion):/.test(requested) ? requested : `legion:${requested}`);
  for (const m of TIERS[t]) if (!chain.includes(m)) chain.push(m);
  return { tier: t, chain };
}

function textOf(r) {
  if (!r || typeof r !== 'object') return '';
  for (const v of [r.text, r.reply, r.response, r.content, r.message]) if (typeof v === 'string' && v) return v;
  const m = r.message?.content ?? r.choices?.[0]?.message?.content;
  if (typeof m === 'string') return m;
  if (Array.isArray(m)) return m.map((p) => p?.text || '').join('');
  return '';
}

async function callLegion(model, messages, maxTokens) {
  const name = legionName(model);
  const r = await fetch(`${LEGION_BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: name, messages, maxTokens, stream: false }),
    signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`legion_${r.status}`);
  const j = await r.json();
  const text = textOf(j);
  if (!text) throw new Error('legion_empty');
  return { text, model: `legion:${j.model || name}`, usage: j.usage || {} };
}

async function callPuter(model, messages, maxTokens) {
  if (!PUTER_BACKUP_TOKEN) throw new Error('no_puter_backup_token');
  const clean = model.replace(/^puter:/, '');
  const r = await fetch('https://api.puter.com/drivers/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${PUTER_BACKUP_TOKEN}` },
    body: JSON.stringify({ interface: 'puter-chat-completion', method: 'complete', args: { messages, model: clean, max_tokens: maxTokens, stream: false } }),
    signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`puter_${r.status}`);
  const j = await r.json();
  const text = textOf(j.result || j);
  if (!text) throw new Error('puter_empty');
  return { text, model: `puter:${clean}`, usage: j.result?.usage || j.usage || {} };
}

function messagesWithImage(messages, imageUrl) {
  if (!imageUrl) return messages;
  const last = messages[messages.length - 1] || { role: 'user', content: '' };
  const text = typeof last.content === 'string' ? last.content : '';
  return [...messages.slice(0, -1), { role: last.role || 'user', content: [{ type: 'text', text }, { type: 'image_url', image_url: { url: imageUrl } }] }];
}

// --- Usage since this process started (the KV aggregation can read the log lines) ---
const started = new Date().toISOString();
const usage = { calls: 0, ok: 0, failed: 0, fallbacks: 0, byPage: {}, byModel: {} };
function count(page, model, ok, fellBack) {
  usage.calls++; ok ? usage.ok++ : usage.failed++; if (fellBack) usage.fallbacks++;
  const p = (usage.byPage[page] ||= { calls: 0, failed: 0 }); p.calls++; if (!ok) p.failed++;
  if (model) usage.byModel[model] = (usage.byModel[model] || 0) + 1;
}

function badRequest(res, error, extra = {}) { return res.status(400).json({ ok: false, error, ...extra }); }

// --- Chat ---
router.post('/chat', async (req, res) => {
  const t0 = Date.now();
  const { messages, model: requested, page: rawPage = 'unknown', maxTokens: rawMax = 512, tier = 'cheap', imageUrl = null } = req.body || {};
  if (!Array.isArray(messages) || !messages.length) return badRequest(res, 'messages_required');
  if (messages.length > MAX_MESSAGES) return badRequest(res, 'too_many_messages', { max: MAX_MESSAGES });
  let chars = 0;
  for (const m of messages) {
    if (!m || typeof m !== 'object' || typeof m.role !== 'string') return badRequest(res, 'bad_message');
    chars += typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content ?? '').length;
  }
  if (chars > MAX_CHARS) return res.status(413).json({ ok: false, error: 'messages_too_long', maxChars: MAX_CHARS });
  if (imageUrl && !/^(https:\/\/|data:image\/)/.test(String(imageUrl))) return badRequest(res, 'bad_image_url');
  const page = String(rawPage).slice(0, 64).replace(/[^\w.:/-]/g, '_') || 'unknown';
  const maxTokens = Math.min(MAX_TOKENS_CAP, Math.max(1, Math.floor(Number(rawMax) || 512)));
  const req2 = typeof requested === 'string' ? requested.trim() : '';

  const live = await legionModels();
  const { tier: costTier, chain: wanted } = chainFor({ requested: req2, tier, imageUrl });
  // Skip Legion models it doesn't serve (when its list is known); Puter models need the backup token.
  let chain = wanted.filter((m) => m.startsWith('puter:') ? !!PUTER_BACKUP_TOKEN : !live.ids || live.ids.has(legionName(m)));
  if (!chain.length) chain = TIERS.cheap.filter((m) => !live.ids || live.ids.has(legionName(m)));
  if (PUTER_BACKUP_TOKEN && !chain.includes('puter:gpt-4o-mini')) chain.push('puter:gpt-4o-mini');
  chain = chain.slice(0, MAX_ATTEMPTS);

  const msgs = messagesWithImage(messages, imageUrl);
  const tried = [];
  for (const model of chain) {
    try {
      const r = model.startsWith('puter:') ? await callPuter(model, msgs, maxTokens) : await callLegion(model, msgs, maxTokens);
      const fellBack = tried.length > 0;
      count(page, r.model, true, fellBack);
      console.log(`[ai-router] ok page=${page} model=${r.model} tier=${costTier} ms=${Date.now() - t0}${fellBack ? ` after=${tried.map((x) => x.model).join(',')}` : ''}`);
      return res.json({ ok: true, text: r.text, modelUsed: r.model, costTier, usage: r.usage, tried, ms: Date.now() - t0 });
    } catch (e) {
      tried.push({ model, error: e.name === 'TimeoutError' ? 'timeout' : String(e.message || e) });
    }
  }
  count(page, null, false, false);
  console.error(`[ai-router] exhausted page=${page} tried=${JSON.stringify(tried)}`);
  return res.status(502).json({ ok: false, error: 'all_providers_exhausted', tried, ms: Date.now() - t0 });
});

// --- Models, health, usage ---
router.get('/models', async (req, res) => {
  const live = await legionModels({ fresh: req.query.fresh === '1' });
  res.json({
    ok: true,
    legion: LEGION_BASE,
    legionUp: !live.error,
    legionError: live.error,
    legionVersion: live.version,
    models: live.list,
    tiers: Object.fromEntries(Object.entries(TIERS).map(([k, v]) => [k, v.filter((m) => !live.ids || live.ids.has(legionName(m)))])),
    puterBackup: !!PUTER_BACKUP_TOKEN,
    limits: { maxTokens: MAX_TOKENS_CAP, maxMessages: MAX_MESSAGES, maxChars: MAX_CHARS, timeoutMs: CHAT_TIMEOUT_MS, attempts: MAX_ATTEMPTS },
    cachedAt: live.at ? new Date(live.at).toISOString() : null,
  });
});

router.get('/health', async (_req, res) => {
  const t0 = Date.now();
  try {
    const r = await fetch(`${LEGION_BASE}/v1/health`, { signal: AbortSignal.timeout(6000) });
    const j = await r.json().catch(() => ({}));
    res.status(r.ok ? 200 : 503).json({ ok: r.ok, legion: { up: r.ok, status: r.status, version: j.version || null, ms: Date.now() - t0 }, puterBackup: !!PUTER_BACKUP_TOKEN });
  } catch (e) {
    res.status(503).json({ ok: false, legion: { up: false, error: e.name === 'TimeoutError' ? 'timeout' : String(e.message || e), ms: Date.now() - t0 }, puterBackup: !!PUTER_BACKUP_TOKEN });
  }
});

router.get('/usage', (_req, res) => {
  res.json({ ok: true, since: started, ...usage });
});

export default router;
