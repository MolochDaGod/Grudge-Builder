/**
 * grudge-id-gateway — uniform auth hub for id.grudge-studio.com
 *
 * Problem (2026-07): DNS/origin for id pointed at the-engine Railway, which only
 * implements a subset of auth (guest/login) and 404s puter, verify, grudge-bridge,
 * sso-check — while grudge-api-production has the full surface.
 *
 * Fix: edge proxy maps every public auth path → Railway grudge-api, rewrites
 * redirects to stay on id.grudge-studio.com, and sets fleet CORS.
 *
 * Path map (fleet buildFleetHubAuthRewrites):
 *   /login                → /api/auth/page  (redirect_uri → redirect)
 *   /auth/*               → /api/auth/*
 *   /api/auth/*           → /api/auth/*
 *   /grudge-game-bootstrap.js → upstream static
 *   /api/health           → upstream health
 *   /                     → /api/auth/page
 */

const DEFAULT_UPSTREAM = "https://grudge-api-production-0d46.up.railway.app";
const DEFAULT_PUBLIC = "https://id.grudge-studio.com";
import {
  isStudioOrigin,
  validateReturnUrl,
} from "../../../shared/fleet/studioOrigins.ts";
import { IDENTITY_ACCOUNTS_API } from "../../../shared/fleet/manifest.ts";

const CANONICAL_API_ORIGIN = IDENTITY_ACCOUNTS_API;

const PUBLIC_READ_PATHS = new Set([
  "/api/health",
  "/grudge-game-bootstrap.js",
  "/grudge-auth-modal.js",
  "/grudge-auth-modal.css",
]);

function isSensitivePath(pathname) {
  return (
    pathname === "/login" ||
    pathname === "/account" ||
    pathname === "/account/" ||
    pathname === "/auth" ||
    pathname === "/auth/" ||
    pathname.startsWith("/auth/") ||
    pathname === "/api/auth" ||
    pathname === "/api/auth/" ||
    pathname.startsWith("/api/auth/")
  );
}

const CORS_ORIGINS = [
  "https://grudgewarlords.com",
  "https://www.grudgewarlords.com",
  "https://client.grudge-studio.com",
  "https://grudge-studio.com",
  "https://id.grudge-studio.com",
  "https://launcher.grudge-studio.com",
  "https://character.grudge-studio.com",
  "https://forge.grudge-studio.com",
  "https://grudge-crafting.puter.site",
  "https://grudgeplatform.io",
  "https://ui.grudge-studio.com",
  "https://dash.grudge-studio.com",
  "https://fleet.grudge-studio.com",
  "https://ai.grudge-studio.com",
  "https://puter.com",
  "https://www.puter.com",
  "https://app.puter.com",
  "https://www.spawn.co",
  "https://spawn.co",
  "https://play.bigspawn.net",
];

const CORS_SUFFIXES = [
  ".grudge-studio.com",
  ".puter.site",
  ".puter.work",
  ".vercel.app",
  ".pages.dev",
  ".workers.dev",
  ".up.railway.app",
  ".github.io",
  ".netlify.app",
  ".netlify.live",
  ".cloudflarepages.com",
  ".grok-sandbox.com",
];

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (CORS_ORIGINS.includes(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return true;
    if (CORS_SUFFIXES.some((s) => u.hostname.endsWith(s) || u.hostname === s.slice(1))) {
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

function corsHeaders(request, opts) {
  const origin = request.headers.get("Origin") || "";
  const pathname = new URL(request.url).pathname;
  const h = new Headers();
  if (origin && isStudioOrigin(origin, opts)) {
    h.set("Access-Control-Allow-Origin", origin);
    h.set("Access-Control-Allow-Credentials", "true");
    h.set("Vary", "Origin");
  } else if (pathname === "/api/passport/view") {
    // A game pass can be read from any address. It is the only key, and no cookie is used.
    h.set("Access-Control-Allow-Origin", "*");
  } else if (
    origin &&
    !isSensitivePath(pathname) &&
    PUBLIC_READ_PATHS.has(pathname) &&
    (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS")
  ) {
    h.set("Access-Control-Allow-Origin", "*");
  }
  h.set(
    "Access-Control-Allow-Methods",
    "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  );
  h.set(
    "Access-Control-Allow-Headers",
    "Content-Type,Authorization,X-Session-Token,X-Spawn-Token,If-Match,X-Progress-Revision,X-Requested-With",
  );
  h.set("Access-Control-Expose-Headers", "X-Progress-Revision,ETag");
  h.set("Access-Control-Max-Age", "86400");
  return h;
}

/**
 * Map public id URL path+query → upstream Railway path+query.
 */
function sanitizeRedirect(raw, opts) {
  if (!raw) return "";
  return validateReturnUrl(raw, {
    base: opts.publicHost,
    dev: opts.dev,
    extraHosts: opts.extraHosts,
    fallback: "",
  });
}

function sanitizeOrigin(raw, opts) {
  const safe = sanitizeRedirect(raw, opts);
  if (!safe) return "";
  try {
    return new URL(safe).origin;
  } catch {
    return "";
  }
}

/**
 * Validate api param: only same-origin or the canonical Railway API origin.
 * Prevents token theft via api=https://evil.example on the login page.
 */
export function sanitizeApi(raw, opts) {
  if (!raw) return "";
  try {
    const apiUrl = new URL(raw);
    const apiOrigin = apiUrl.origin;
    // Reject userinfo tricks (evil@host)
    if (apiUrl.username || apiUrl.password) {
      return "";
    }
    // Accept same-origin (localhost dev) or the exact canonical API origin (https only)
    if (apiOrigin === opts.publicHost.replace(/\/$/, "") || apiOrigin === CANONICAL_API_ORIGIN) {
      return apiOrigin;
    }
  } catch {
    // Invalid URL: drop it
  }
  return "";
}

function mapUpstreamPath(url, opts) {
  const publicHost = opts.publicHost;
  const path = url.pathname;
  const params = new URLSearchParams(url.search);

  // Account settings (ways to sign in + username) — same auth HTML, account view
  if (path === "/account" || path === "/account/") {
    const q = new URLSearchParams();
    q.set("view", "account");
    if (params.get("api")) q.set("api", params.get("api"));
    const safeApi = sanitizeApi(params.get("api"), opts);
    if (safeApi) q.set("api", safeApi);
    return "/api/auth/page?" + q.toString();
  }

  // Pretty login entry — canonical for all apps
  if (path === "/login" || path === "/login/") {
    // Auth page now accepts redirect_uri|redirect|return|return_to (browser bar keeps public query).
    // Still pass every alias so client-side qs parsing cannot miss the crafting handoff.
    const redirect =
      params.get("redirect_uri") ||
      params.get("redirect") ||
      params.get("return") ||
      params.get("return_to") ||
      params.get("returnUrl");
    const q = new URLSearchParams();
    const safeRedirect = sanitizeRedirect(redirect, opts);
    if (safeRedirect) {
      // Dual-write: public fleet param + legacy auth-page param
      q.set("redirect_uri", safeRedirect);
      q.set("redirect", safeRedirect);
    }
    if (params.get("app")) q.set("app", params.get("app"));
    const origin = sanitizeOrigin(params.get("origin") || params.get("audience"), opts);
    if (origin) q.set("origin", origin);
    if (params.get("handoff")) q.set("handoff", params.get("handoff"));
    const safeApiLogin = sanitizeApi(params.get("api"), opts);
    if (safeApiLogin) q.set("api", safeApiLogin);
    if (params.get("state")) q.set("state", params.get("state"));
    if (params.get("scope")) q.set("scope", params.get("scope"));
    return "/api/auth/page" + (q.toString() ? `?${q}` : "");
  }

  // Bare /auth → sign-in page (NOT bare /api/auth which 404'd without a handler)
  if (path === "/auth" || path === "/auth/") {
    const redirect =
      params.get("redirect_uri") ||
      params.get("redirect") ||
      params.get("return") ||
      params.get("return_to") ||
      params.get("returnUrl");
    const q = new URLSearchParams();
    const safeRedirect = sanitizeRedirect(redirect, opts);
    if (safeRedirect) {
      q.set("redirect_uri", safeRedirect);
      q.set("redirect", safeRedirect);
    }
    if (params.get("app")) q.set("app", params.get("app"));
    const origin = sanitizeOrigin(params.get("origin") || params.get("audience"), opts);
    if (origin) q.set("origin", origin);
    if (params.get("handoff")) q.set("handoff", params.get("handoff"));
    const safeApiAuth = sanitizeApi(params.get("api"), opts);
    if (safeApiAuth) q.set("api", safeApiAuth);
    if (params.get("state")) q.set("state", params.get("state"));
    if (params.get("scope")) q.set("scope", params.get("scope"));
    return "/api/auth/page" + (q.toString() ? `?${q}` : "");
  }

  // Legacy /auth/* hub paths → /api/auth/* (sso-check, puter, …)
  if (path.startsWith("/auth/")) {
    const rest = path.slice("/auth".length);
    // Keep query as-is (sso-check uses ?return=)
    return "/api/auth" + rest + url.search;
  }

  // Bare /api/auth?query → auth page (WCS / grudgewarlords deep links)
  if (path === "/api/auth" || path === "/api/auth/") {
    const redirect =
      params.get("redirect_uri") ||
      params.get("redirect") ||
      params.get("return") ||
      params.get("return_to") ||
      params.get("returnUrl");
    const q = new URLSearchParams();
    const safeRedirect = sanitizeRedirect(redirect, opts);
    if (safeRedirect) {
      q.set("redirect_uri", safeRedirect);
      q.set("redirect", safeRedirect);
    }
    if (params.get("app")) q.set("app", params.get("app"));
    const origin = sanitizeOrigin(params.get("origin") || params.get("audience"), opts);
    if (origin) q.set("origin", origin);
    if (params.get("handoff")) q.set("handoff", params.get("handoff"));
    const safeApi3 = sanitizeApi(params.get("api"), opts);
    if (safeApi3) q.set("api", safeApi3);
    if (params.get("state")) q.set("state", params.get("state"));
    if (params.get("scope")) q.set("scope", params.get("scope"));
    return "/api/auth/page" + (q.toString() ? `?${q}` : "");
  }

  // Root → auth page
  if (path === "/" || path === "") {
    const redirect =
      params.get("redirect_uri") ||
      params.get("redirect") ||
      params.get("return") ||
      params.get("return_to");
    const q = new URLSearchParams();
    const safeRedirect = sanitizeRedirect(redirect, opts);
    if (safeRedirect) {
      q.set("redirect_uri", safeRedirect);
      q.set("redirect", safeRedirect);
    }
    return "/api/auth/page" + (q.toString() ? `?${q}` : "");
  }

  // Everything else (api/auth/*, bootstrap, health, static) as-is
  return path + url.search;
}

/**
 * Pick fleet return URL from any accepted alias. NEVER drop this on rewrites —
 * missing return is why users get stuck on id.grudge-studio.com after login.
 */
function pickRedirectParam(searchParams, opts = {}) {
  const raw = (
    searchParams.get("redirect_uri") ||
    searchParams.get("redirect") ||
    searchParams.get("return") ||
    searchParams.get("return_to") ||
    searchParams.get("returnUrl") ||
    ""
  );
  return sanitizeRedirect(raw, opts);
}

/**
 * Pretty /login URL that dual-writes redirect_uri + redirect for auth-page JS.
 */
function prettyLoginLocation(searchParams, opts = {}) {
  const redir = pickRedirectParam(searchParams, opts);
  if (!redir) {
    const raw = searchParams.toString();
    return raw ? `/login?${raw}` : "/login";
  }
  const q = new URLSearchParams();
  q.set("redirect_uri", redir);
  q.set("redirect", redir);
  for (const key of ["app", "origin", "handoff", "api", "audience", "state", "scope"]) {
    if (key === "origin" || key === "audience") {
      const origin = sanitizeOrigin(
        searchParams.get(key),
        opts,
      );
      if (origin) q.set("origin", origin);
      continue;
    }
    if (key === "api") {
      const safeApi = sanitizeApi(searchParams.get(key), opts);
      if (safeApi) q.set("api", safeApi);
      continue;
    }
    if (searchParams.get(key)) q.set(key, searchParams.get(key));
  }
  return `/login?${q.toString()}`;
}

/**
 * Rewrite Location so browsers never leave id.grudge-studio.com for auth hops.
 */
function rewriteLocation(loc, publicHost, upstreamHost, opts = {}) {
  if (!loc) return loc;
  try {
    // Absolute upstream URL → public host
    if (loc.startsWith("http://") || loc.startsWith("https://")) {
      const u = new URL(loc);
      if (
        u.hostname.includes("railway.app") ||
        u.hostname === upstreamHost ||
        u.hostname === "the-engine.up.railway.app"
      ) {
        // Map Railway auth paths back to pretty id paths
        if (u.pathname.startsWith("/api/auth/page") || u.pathname === "/login" || u.pathname === "/login/") {
          return publicHost.replace(/\/$/, "") + prettyLoginLocation(u.searchParams, opts);
        }
        let p = u.pathname + u.search + u.hash;
        return publicHost.replace(/\/$/, "") + p;
      }
      // Non-railway absolute (Discord, app return URLs) — leave alone
      return loc;
    }
    // Relative /api/auth/page or /login → pretty /login with ALL return aliases
    if (loc.startsWith("/api/auth/page") || loc.startsWith("/login")) {
      const u = new URL(loc, publicHost);
      return prettyLoginLocation(u.searchParams, opts);
    }
    return loc;
  } catch {
    return loc;
  }
}

/**
 * Auth UI is embedded in super-engine / fleet iframes (grudge-studio.com, Vercel games).
 * Do NOT send X-Frame-Options: SAMEORIGIN — browsers refuse cross-origin frames.
 * CSP frame-ancestors is the allowlist (apex + wildcards + local dev).
 */
function securityHeaders() {
  const frameAncestors = [
    "'self'",
    "https://grudge-studio.com",
    "https://www.grudge-studio.com",
    "https://*.grudge-studio.com",
    "https://grudgewarlords.com",
    "https://www.grudgewarlords.com",
    "https://*.vercel.app",
    "https://*.puter.site",
    "https://*.puter.work",
    "https://puter.com",
    "https://*.pages.dev",
    "https://*.workers.dev",
    "https://*.github.io",
    "https://*.netlify.app",
    "https://*.grok.me",
    "https://*.grok-sandbox.com",
    "https://www.spawn.co",
    "https://spawn.co",
    "https://*.spawn.co",
    "https://play.bigspawn.net",
    "https://*.bigspawn.net",
    "https://*.grok-sandbox.com",
    "http://localhost:5173",
    "http://localhost:5000",
    "http://127.0.0.1:5173",
    "http://127.0.0.1:5000",
  ].join(" ");
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    // Login opens in its own window and hands the result back with window.opener. Any other value cuts that tie,
    // because the game that opened the window sends no such header. Who may receive a result is decided by the login page.
    "Cross-Origin-Opener-Policy": "unsafe-none",
    "Permissions-Policy": "popups=*",
    "Content-Security-Policy": `frame-ancestors ${frameAncestors}`,
  };
}

/**
 * Rewrite Set-Cookie so sessions stick on id.grudge-studio.com for the full policy window
 * and can be shared across *.grudge-studio.com (Domain=.grudge-studio.com).
 * Default Max-Age = 30 days when upstream omits or uses a short value.
 */
/** Match Railway JWT_SESSION_TTL default (365d) — max allowed fleet cookie */
const SESSION_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;
const TELEGRAM_CLIENT_ID = "8680051064";

function b64urlToBytes(s) {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function verifyTelegramIdToken(idToken) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw new Error("Invalid Telegram token");
  const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
  const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
  if (payload.iss !== "https://oauth.telegram.org") throw new Error("Unexpected Telegram issuer");
  if (String(payload.aud) !== TELEGRAM_CLIENT_ID) throw new Error("Unexpected Telegram audience");
  if (!payload.exp || payload.exp * 1000 < Date.now() - 60000) throw new Error("Telegram login expired");
  const jwks = await fetch("https://oauth.telegram.org/.well-known/jwks.json").then((r) => r.json());
  const jwk = (jwks.keys || []).find((k) => k.kid === header.kid) || (jwks.keys || [])[0];
  if (!jwk) throw new Error("Telegram key missing");
  const algo = jwk.kty === "EC"
    ? { name: "ECDSA", namedCurve: jwk.crv }
    : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", jwk, algo, false, ["verify"]);
  const ok = await crypto.subtle.verify(
    jwk.kty === "EC" ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5",
    key,
    b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) throw new Error("Telegram signature rejected");
  return payload;
}

async function handleTelegramLogin(request, upstreamBase, upstreamHost) {
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  // The Login Widget posts signed fields, which the server checks itself.
  const widget = !body.id_token && body.hash;
  let claims;
  try {
    claims = widget ? { id: body.id } : await verifyTelegramIdToken(body.id_token);
  } catch (err) {
    return new Response(JSON.stringify({ success: false, error: String(err.message || err) }), {
      status: 401,
      headers: { "content-type": "application/json", ...Object.fromEntries(corsHeaders(request)) },
    });
  }
  const tgId = String(claims.id || "");
  if (!tgId) {
    return new Response(JSON.stringify({ success: false, error: "Telegram user id missing" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    host: upstreamHost,
  };
  const upstream = await fetch(`${upstreamBase}/api/auth/telegram`, {
    method: "POST",
    headers,
    body: JSON.stringify(widget ? body : { id_token: body.id_token }),
  });
  const outHeaders = new Headers(upstream.headers);
  corsHeaders(request).forEach((v, k) => outHeaders.set(k, v));
  Object.entries(securityHeaders()).forEach(([k, v]) => outHeaders.set(k, v));
  const cookies = typeof outHeaders.getSetCookie === "function" ? outHeaders.getSetCookie() : [];
  if (cookies.length) {
    outHeaders.delete("Set-Cookie");
    for (const sc of cookies) outHeaders.append("Set-Cookie", rewriteSetCookie(sc));
  }
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
}

function rewriteSetCookie(setCookieHeader) {
  if (!setCookieHeader) return setCookieHeader;
  // Headers may be multi-value; callers pass one cookie string at a time
  let c = String(setCookieHeader);
  // Drop Railway-host Domain if present
  c = c.replace(/;\s*Domain=[^;]*/gi, "");
  // Studio-wide SSO for first-party apps
  if (!/;\s*Domain=/i.test(c)) {
    c += "; Domain=.grudge-studio.com";
  }
  if (!/;\s*Secure/i.test(c)) c += "; Secure";
  if (!/;\s*SameSite=/i.test(c)) c += "; SameSite=Lax";
  if (!/;\s*Path=/i.test(c)) c += "; Path=/";
  // Signing out: this one has to end the cookie, not renew it.
  if (/Max-Age=0(?:;|$)/i.test(c)) return c;
  if (/Max-Age=/i.test(c)) {
    c = c.replace(/Max-Age=\d+/i, `Max-Age=${SESSION_COOKIE_MAX_AGE}`);
  } else {
    c += `; Max-Age=${SESSION_COOKIE_MAX_AGE}`;
  }
  // Prefer long Expires matching max-age
  const exp = new Date(Date.now() + SESSION_COOKIE_MAX_AGE * 1000).toUTCString();
  if (/Expires=/i.test(c)) {
    c = c.replace(/Expires=[^;]*/i, `Expires=${exp}`);
  } else {
    c += `; Expires=${exp}`;
  }
  return c;
}

export default {
  async fetch(request, env) {
    const upstreamBase = (env.UPSTREAM || DEFAULT_UPSTREAM).replace(/\/$/, "");
    const publicHost = (env.PUBLIC_HOST || DEFAULT_PUBLIC).replace(/\/$/, "");
    const upstreamHost = new URL(upstreamBase).hostname;
    const dev = String(env?.ENVIRONMENT || "production").toLowerCase() === "development";
    const extraHosts = env?.AUTH_ALLOWED_RETURN_HOSTS || "";
    const studioOpts = { dev, extraHosts, publicHost };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, studioOpts) });
    }

    const url = new URL(request.url);
    if (url.pathname === "/api/auth/telegram" && request.method === "POST") {
      return handleTelegramLogin(request, upstreamBase, upstreamHost);
    }
    const mapped = mapUpstreamPath(url, studioOpts);
    const target = upstreamBase + mapped;

    const init = {
      method: request.method,
      headers: new Headers(request.headers),
      redirect: "manual",
    };
    // Upstream expects its own Host
    init.headers.set("Host", upstreamHost);
    init.headers.set("X-Forwarded-Host", "id.grudge-studio.com");
    init.headers.set("X-Forwarded-Proto", "https");
    init.headers.set("X-Grudge-Auth-Gateway", "id-gateway");
    // Drop hop-by-hop
    init.headers.delete("cf-connecting-ip");
    init.headers.delete("cf-ray");

    if (request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
    }

    let upstream;
    try {
      upstream = await fetch(target, init);
    } catch (err) {
      return new Response(
        JSON.stringify({
          error: "Auth upstream unreachable",
          upstream: upstreamBase,
          message: String(err?.message || err),
        }),
        {
          status: 502,
          headers: {
            "Content-Type": "application/json",
            ...Object.fromEntries(corsHeaders(request, studioOpts)),
          },
        },
      );
    }

    const outHeaders = new Headers(upstream.headers);
    // CORS overlay
    const ch = corsHeaders(request, studioOpts);
    ch.forEach((v, k) => outHeaders.set(k, v));
    // Drop upstream frame blockers (helmet SAMEORIGIN, etc.) so fleet iframes work
    outHeaders.delete("X-Frame-Options");
    outHeaders.delete("x-frame-options");
    outHeaders.delete("Cross-Origin-Opener-Policy");
    outHeaders.delete("Cross-Origin-Embedder-Policy");
    outHeaders.delete("cross-origin-opener-policy");
    outHeaders.delete("cross-origin-embedder-policy");
    Object.entries(securityHeaders()).forEach(([k, v]) => outHeaders.set(k, v));
    outHeaders.set("X-Grudge-Auth-Gateway", "id-gateway");
    outHeaders.set("X-Grudge-Upstream", upstreamHost);

    // Force executable MIME for fleet JS embeds. Upstream Express has served
    // .js as application/octet-stream; browsers refuse under strict MIME checking.
    // Also cover modal CSS so id embeds stay correct.
    const pathLower = url.pathname.toLowerCase();
    if (
      pathLower.endsWith(".js") ||
      pathLower === "/grudge-game-bootstrap.js" ||
      pathLower === "/grudge-auth-modal.js"
    ) {
      outHeaders.set("Content-Type", "application/javascript; charset=utf-8");
    } else if (pathLower.endsWith(".css") || pathLower === "/grudge-auth-modal.css") {
      outHeaders.set("Content-Type", "text/css; charset=utf-8");
    }

    // Rewrite redirects to stay on public host
    const loc = outHeaders.get("Location");
    if (loc) {
      outHeaders.set(
        "Location",
        rewriteLocation(loc, publicHost, upstreamHost, studioOpts),
      );
    }

    // Rewrite Set-Cookie for long-lived studio-wide SSO on *.grudge-studio.com
    const cookies = [];
    if (typeof outHeaders.getSetCookie === "function") {
      for (const sc of outHeaders.getSetCookie()) {
        cookies.push(rewriteSetCookie(sc));
      }
    } else {
      const single = outHeaders.get("Set-Cookie");
      if (single) cookies.push(rewriteSetCookie(single));
    }
    if (cookies.length) {
      outHeaders.delete("Set-Cookie");
      for (const sc of cookies) {
        outHeaders.append("Set-Cookie", sc);
      }
    }

    /**
     * Auth page is proxied: browser URL stays /login?redirect_uri=… while upstream
     * historically only set ?redirect=. Client JS reads location.search — without
     * reading redirect_uri, handoff never returns to grudge-crafting.puter.site.
     * Patch the HTML at the edge so returnTo always sees fleet redirect_uri.
     */
    const ctype = (outHeaders.get("Content-Type") || "").toLowerCase();
    const isAuthHtml =
      ctype.includes("text/html") &&
      (mapped.startsWith("/api/auth/page") ||
        url.pathname === "/login" ||
        url.pathname === "/" ||
        url.pathname.startsWith("/api/auth/page"));
    if (isAuthHtml && request.method === "GET") {
      let html = await upstream.text();
      let patched = html
        .replace(
          /const returnTo = qs\.get\("redirect"\) \|\| qs\.get\("return_to"\) \|\| null;/,
          'const returnTo = qs.get("redirect_uri") || qs.get("redirect") || qs.get("return_to") || qs.get("return") || qs.get("returnUrl") || null;',
        )
        .replace(
          /const returnTo = qs\.get\("redirect_uri"\) \|\| qs\.get\("redirect"\) \|\| qs\.get\("return_to"\) \|\| qs\.get\("return"\) \|\| qs\.get\("returnUrl"\) \|\| null;/,
          'const returnTo = qs.get("redirect_uri") || qs.get("redirect") || qs.get("return_to") || qs.get("return") || qs.get("returnUrl") || null;',
        )
        .replace(
          /let returnTo = qs\.get\("redirect_uri"\) \|\| qs\.get\("redirect"\) \|\| qs\.get\("return_to"\) \|\| qs\.get\("return"\) \|\| qs\.get\("returnUrl"\) \|\| null;/,
          'let returnTo = isAllowedReturnUrl(qs.get("redirect_uri") || qs.get("redirect") || qs.get("return_to") || qs.get("return") || qs.get("returnUrl") || "", { allowRelative: true });',
        );

      // Arrow glyphs before Back/Sign-in render as "ack" / "ign in page" in some fonts.
      patched = patched
        .replace(/>[^A-Za-z0-9<]{1,6}\s*Back<\/button>/g, ">Back</button>")
        .replace(/>[^A-Za-z0-9<]{1,6}\s*Sign in page<\/button>/g, ">Sign in page</button>");

      // Absolute brand assets so proxied /login (e.g. warlord-genesis.vercel.app/login) still paints.
      patched = patched
        .replace(
          /url\(["']?\/auth-bg-racalvin\.jpg["']?\)/g,
          'url("https://id.grudge-studio.com/auth-bg-racalvin.jpg")',
        )
        .replace(
          /src=["']\/grudge-id-logo\.png["']/g,
          'src="https://id.grudge-studio.com/grudge-id-logo.png"',
        )
        .replace(
          /src=["']\/brand\/logo\.png["']/g,
          'src="https://id.grudge-studio.com/brand/logo.png"',
        );

      // Inject missing fleet HOST_LABELS (Warlord Genesis + crafting)
      if (patched.includes("HOST_LABELS")) {
        if (!patched.includes("grudge-crafting.puter.site")) {
          patched = patched.replace(
            '"wcs.grudge-studio.com": "Warlord Crafting Suite",',
            '"wcs.grudge-studio.com": "Warlord Crafting Suite",\n  "grudge-crafting.puter.site": "Warlord Crafting Suite",',
          );
        }
        if (!patched.includes("warlord-genesis.vercel.app")) {
          patched = patched.replace(
            '"www.grudgewarlords.com": "Grudge Warlords",',
            '"www.grudgewarlords.com": "Grudge Warlords",\n  "warlord-genesis.vercel.app": "Warlord Genesis",\n  "warstrat.grudge-studio.com": "Warlord Genesis",',
          );
        }
      }
      if (patched.includes("APP_LABELS") && !patched.includes('genesis: "Warlord Genesis"')) {
        patched = patched.replace(
          'warlords: "Grudge Warlords",',
          'warlords: "Grudge Warlords",\n  genesis: "Warlord Genesis",\n  warlord: "Warlord Genesis",',
        );
      }
      // Preview vercel hosts opened from warlord-genesis-*
      if (
        patched.includes('host.endsWith(".vercel.app")') &&
        !patched.includes('host.startsWith("warlord-genesis")')
      ) {
        patched = patched.replace(
          'if (host.endsWith(".vercel.app")) return "Grudge App";',
          'if (host.endsWith(".vercel.app")) {\n        if (host.startsWith("warlord-genesis")) return "Warlord Genesis";\n        if (host.startsWith("voxgrudge")) return "VoxGrudge";\n        return "Grudge App";\n      }',
        );
      }

      if (!patched.includes("btn-telegram")) {
        patched = patched.replace(
          "</body>",
          `<script>(function(){var id=${TELEGRAM_CLIENT_ID};function load(){if(window.Telegram&&Telegram.Login&&Telegram.Login.auth)return Promise.resolve();return new Promise(function(ok,bad){var s=document.createElement("script");s.src="https://telegram.org/js/telegram-login.js";s.async=true;s.onload=function(){ok();};s.onerror=function(){bad(new Error("Telegram login failed to load"));};document.head.appendChild(s);});}var row=document.querySelector(".oauth-row");var btn=document.getElementById("btn-telegram");if(!btn&&row){btn=document.createElement("button");btn.className="oauth";btn.id="btn-telegram";btn.type="button";btn.title="Telegram";btn.setAttribute("aria-label","Sign in with Telegram");btn.textContent="Tg";row.appendChild(btn);}if(!btn)return;btn.addEventListener("click",async function(){if(typeof busy==="function")busy(btn,true,"Opening…");try{await load();var result=await new Promise(function(ok){Telegram.Login.auth({client_id:id,scope:["profile","write"],lang:"en"},ok);});if(!result||result.error||!result.id_token){if(result&&result.error&&result.error!=="popup_closed"&&typeof toast==="function")toast(String(result.error||"Telegram sign-in was cancelled."),"error");return;}var user=await api("/api/auth/telegram",{method:"POST",body:JSON.stringify({id_token:result.id_token})});await afterAuth(user);}catch(e){if(typeof toast==="function")toast((e&&e.message)||"Telegram sign-in failed.","error");}finally{if(typeof busy==="function")busy(btn,false);}});})();</script></body>`,
        );
      }
      outHeaders.delete("content-length");
      outHeaders.set("X-Grudge-Auth-ReturnTo-Patch", "1");
      outHeaders.set("X-Grudge-Auth-Ui-Patch", "warlord-login-v1");
      return new Response(patched, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: outHeaders,
      });
    }

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  },
};
