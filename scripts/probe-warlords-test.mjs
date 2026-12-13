/** Read-only HTTP readiness gate. Does not claim gameplay or load-test coverage. */
const origin = new URL(process.argv[2] || 'https://test.grudge-studio.com');
const allowedCanonicalHosts = new Set([
  'test.grudge-studio.com',
  'grudge.studio',
  'www.grudge.studio',
  'grudgewarlords.com',
  'www.grudgewarlords.com',
  'client.grudge-studio.com',
]);
if (origin.protocol !== 'https:' || origin.username || origin.password ||
    !(allowedCanonicalHosts.has(origin.hostname) || origin.hostname.endsWith('.vercel.app'))) {
  throw new Error('Expected a canonical Grudge origin or an HTTPS Vercel preview URL.');
}
const headers = { 'Cache-Control': 'no-cache' };
if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) {
  headers['x-vercel-protection-bypass'] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
}
const checks = [
  ['/', 'html'],
  ['/intro', 'html'],
  ['/lobby', 'html'],
  ['/lobby/maps', 'html'],
  ['/account', 'html'],
  ['/deployments', 'html'],
  ['/release.json', 'release'],
  ['/tutorial', 'html'],
  ['/home-island', 'redirect-spawn'],
  ['/world-map', 'html'],
  ['/play?sector=haven_shore&mode=zone&city=haven_port', 'html'],
  ['/lore', 'lore'],
  ['/api/health', 'json'],
  ['/api/colyseus/health', 'json'],
];
const results = await Promise.allSettled(checks.map(async ([path, kind]) => {
  const response = await fetch(new URL(path, origin.origin), {
    headers, redirect: 'manual', signal: AbortSignal.timeout(20000),
  });
  if (kind === 'release' && response.status === 404 && process.env.PROBE_EXPECT_RELEASE === 'false') {
    console.log(`SKIP ${path} (previous alias has no release file yet)`);
    return;
  }
  if (kind === 'redirect-spawn') {
    if ([301, 302, 307, 308].includes(response.status)) {
      const loc = response.headers.get('location') || '';
      if (!loc.includes('spawn.co/@racalvin/grudge-warlords')) {
        throw new Error(`${path}: expected Spawn world Location, got ${loc}`);
      }
      console.log(`PASS ${path} → ${loc}`);
      return;
    }
    // Pre-promote / prior alias may still serve the SPA until client deploy.
    if (response.status === 200 && process.env.PROBE_EXPECT_RELEASE === 'false') {
      console.log(`SKIP ${path} (legacy SPA until client promote)`);
      return;
    }
    throw new Error(`${path}: expected redirect to Spawn, got HTTP ${response.status}`);
  }
  // Alias hosts (e.g. client.grudge-studio.com) may 3xx their root to the canonical
  // Warlords origin on purpose. Accept that only when the target is another allowed host.
  if (kind === 'html' && [301, 302, 307, 308].includes(response.status)) {
    const loc = response.headers.get('location') || '';
    let target = null;
    try { target = new URL(loc, origin.origin); } catch { target = null; }
    if (target && target.protocol === 'https:' && target.hostname !== origin.hostname &&
        allowedCanonicalHosts.has(target.hostname)) {
      console.log(`PASS ${path} → ${target.href} (canonical host redirect)`);
      return;
    }
  }
  if (response.status !== 200) throw new Error(`${path}: HTTP ${response.status}`);
  const mime = response.headers.get('content-type') || '';
  if (!mime.includes(['json', 'release'].includes(kind) ? 'application/json' : 'text/html')) {
    throw new Error(`${path}: unexpected content type (possible SPA fallback)`);
  }
  if (kind === 'json' || kind === 'release') {
    const data = await response.json();
    if (kind === 'release' && process.env.PROBE_EXPECT_RELEASE !== 'false' && process.env.GITHUB_SHA && data.commit !== process.env.GITHUB_SHA) {
      throw new Error(`${path}: deployment commit does not match this build`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        data.error || data.ok === false || data.success === false ||
        ['error', 'unhealthy', 'degraded', 'down'].includes(data.status)) {
      throw new Error(`${path}: service reports unhealthy response`);
    }
  } else {
    const html = await response.text();
    if (kind === 'lore') {
      if (!html.includes('Lore Library | Grudge Studio') ||
          !html.includes('/lore/tome-of-seasons-and-gods.html')) {
        throw new Error(`${path}: expected canonical lore library and Black Tome link`);
      }
    } else if (!html.includes('<script') || !/id=["']root["']/.test(html)) {
      throw new Error(`${path}: expected React game shell`);
    }
  }
  console.log(`PASS ${path}`);
}));
const failures = results.filter(r => r.status === 'rejected');
for (const failure of failures) console.error(failure.reason.message);
if (failures.length) process.exitCode = 1;
