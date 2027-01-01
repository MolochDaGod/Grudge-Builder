#!/usr/bin/env node
/**
 * Checks that Puter sign-in refuses anyone Puter has not confirmed.
 * Usage: node scripts/smoke-puter-sso.mjs [baseUrl]
 */
const base = (process.argv[2] || process.env.API_URL || "http://127.0.0.1:5000").replace(/\/$/, "");
let bad = 0;
for (const body of [{ puterId: "smoke", puterUsername: "smoke-test" }, { puterToken: "not-a-real-puter-token-000000" }]) {
  const res = await fetch(`${base}/api/auth/puter-sso`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  const ok = res.status === 401 && !data.token;
  if (!ok) bad++;
  console.log(`[smoke-puter-sso] ${ok ? "OK" : "FAIL"} ${Object.keys(body)[0]} -> HTTP ${res.status}`);
}
process.exit(bad ? 1 : 0);
