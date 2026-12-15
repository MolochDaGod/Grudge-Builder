// Smoke test: mounts the router on a throwaway port and calls it against the live Legion.
//   node server/ai/gruda-ai-router/server/ai-router.smoke.mjs
import express from 'express';
import aiRouter from './ai-router.mjs';
const app = express(); app.use(express.json({ limit: '1mb' })); app.use('/api/ai', aiRouter);
const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/ai`;
const post = (b) => fetch(`${base}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => [r.status, await r.json()]);
let fail = 0; const ok = (what, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what} ${extra}`); if (!cond) fail++; };
const m = await fetch(`${base}/models`).then((r) => r.json());
ok('models lists Legion live', m.ok && m.legionUp && m.models.length > 0, `${m.models.length} models, tiers.cheap=${m.tiers.cheap.join(',')}`);
const h = await fetch(`${base}/health`).then((r) => r.json());
ok('health', h.ok && h.legion.up, `legion ${h.legion.version} ${h.legion.ms}ms`);
let [s, j] = await post({ messages: [{ role: 'user', content: 'Reply with the single word OK.' }], tier: 'cheap', page: 'smoke', maxTokens: 10 });
ok('chat cheap', s === 200 && j.ok && j.text.length > 0, `${j.modelUsed} ${j.ms}ms "${String(j.text).slice(0, 40)}"`);
[s, j] = await post({ messages: [{ role: 'user', content: 'Reply with the single word OK.' }], model: 'legion:llama-3.1-8b', page: 'smoke-legacy', maxTokens: 10 });
ok('legacy model name still answers', s === 200 && j.ok, `${j.modelUsed}`);
[s, j] = await post({ messages: [{ role: 'user', content: 'Reply OK.' }], model: 'legion:no-such-model', page: 'smoke-unknown', maxTokens: 10 });
ok('unknown model falls back to the tier', s === 200 && j.ok, `${j.modelUsed}`);
[s, j] = await post({ messages: 'hi' }); ok('bad body is 400', s === 400 && j.error === 'messages_required');
[s, j] = await post({ messages: [{ role: 'user', content: 'x'.repeat(70000) }] }); ok('too long is 413', s === 413);
const u = await fetch(`${base}/usage`).then((r) => r.json()); ok('usage counts', u.calls >= 3, `calls=${u.calls} fallbacks=${u.fallbacks}`);
srv.close(); process.exit(fail ? 1 : 0);
