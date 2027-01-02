/**
 * grudge-id-gateway: the front door of id.grudge-studio.com.
 *
 * - The sign-in, account and sign-out pages are served from here, so they open without waiting for the game server and a
 *   fix to them goes live with this Worker alone. The page is server/templates/auth-page.html, the same file the server has.
 * - Someone who is already signed in is sent straight back to the app that asked, without seeing the page.
 * - An app that names scopes gets a 15 minute read-only pass for those, never the login itself. See docs/GRUDGE_ID_LOGIN.md.
 * - Everything else (/api/*, /auth/*, scripts, pictures) goes to the game server, and its redirects and cookies are kept on
 *   this address.
 */

const DEFAULT_UPSTREAM = "https://grudge-api-production-0d46.up.railway.app";
const DEFAULT_PUBLIC = "https://id.grudge-studio.com";
import {
  isStudioOrigin,
  validateReturnUrl,
} from "../../../shared/fleet/studioOrigins.ts";
import { IDENTITY_ACCOUNTS_API } from "../../../shared/fleet/manifest.ts";
import { injectAuthPageConfig } from "../../../server/authPageSanitize.ts";
import AUTH_PAGE from "../../../server/templates/auth-page.html";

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

function mapUpstreamPath(url) {
  // Legacy /auth/* hub paths → /api/auth/* (sso-check, puter, …). The query stays as it is.
  if (url.pathname.startsWith("/auth/") && url.pathname !== "/auth/") return "/api/auth" + url.pathname.slice("/auth".length) + url.search;
  return url.pathname + url.search;
}

/** Addresses that show the page. The page itself reads the address to know which view to open. */
const PAGE_PATHS = new Set(["/", "/login", "/auth", "/api/auth", "/api/auth/page", "/account", "/logout"]);
/** Addresses people type or old links use. */
const ALIASES = { "/signin": "/login", "/sign-in": "/login", "/signup": "/login", "/sign-up": "/login", "/register": "/login", "/profile": "/account", "/settings": "/account", "/signout": "/logout", "/sign-out": "/logout" };
const plainPath = (pathname) => pathname.replace(/\/+$/, "") || "/";

/** The login cookie as the browser sent it. A damaged one counts as not signed in. */
const sessionOf = (request) => {
  const raw = /(?:^|;\s*)grudge_auth_token=([^;]+)/.exec(request.headers.get("Cookie") || "")?.[1] || "";
  try { decodeURIComponent(raw); return raw; } catch { return ""; }
};
const SCOPES = ["profile", "spawn", "characters", "equipment", "bag"];
/** What was asked for. Words we don't know never turn into the whole login: they get the smallest pass. */
export const scopesIn = (raw) => {
  const asked = String(raw || "").split(/[\s,+]+/).filter(Boolean), known = SCOPES.filter((s) => asked.includes(s));
  return known.length || !asked.length ? known : ["profile"];
};
/** Who a pass is made for: the name the app gives, or its address. */
const clientIn = (params, returnTo) => {
  const name = String(params.get("client") || "").trim().toLowerCase();
  return /^@?[a-z0-9][a-z0-9._/-]{0,79}$/.test(name) ? name : new URL(returnTo).hostname;
};

/**
 * Where someone who is already signed in goes, or null when they need to see the page.
 * Only for a real page visit with an allowed way back. A login window (origin=) needs the page, to talk to its opener.
 */
async function straightBack(request, url, ctx) {
  const params = url.searchParams, session = sessionOf(request), dest = request.headers.get("Sec-Fetch-Dest");
  if (!session || request.method !== "GET" || (dest && dest !== "document")) return null;
  if (!["/", "/login", "/auth"].includes(plainPath(url.pathname))) return null;
  if (["origin", "audience", "handoff", "prompt", "via", "view", "grudge_token"].some((k) => params.has(k))) return null;
  const returnTo = pickRedirectParam(params, ctx.opts);
  if (!returnTo || new URL(returnTo).origin === ctx.publicHost) return null;
  const headers = { Cookie: `grudge_auth_token=${session}`, Authorization: `Bearer ${decodeURIComponent(session)}`, Accept: "application/json", "X-Forwarded-Host": "id.grudge-studio.com", "X-Forwarded-Proto": "https", "X-Grudge-Auth-Gateway": "id-gateway" };
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) headers["X-Forwarded-For"] = ip;
  const scopes = scopesIn(params.get("scope")), state = params.get("state");
  try {
    if (scopes.length) {
      const r = await fetch(`${ctx.upstreamBase}/api/passport/pass`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ game: clientIn(params, returnTo), scopes }), signal: AbortSignal.timeout(5000) });
      const d = r.ok ? await r.json() : null;
      if (!d?.pass) return null;
      const to = new URL(returnTo), h = new URLSearchParams(to.hash.slice(1));
      h.set("grudge_pass", d.pass); h.set("grudge_scope", d.scopes.join(" ")); h.set("expires_in", String(d.expiresIn));
      if (state) h.set("state", state);
      to.hash = h.toString();
      return { location: to.toString(), cookies: [] };
    }
    const r = await fetch(`${ctx.upstreamBase}/api/auth/sso-check?return=${encodeURIComponent(returnTo)}`, { headers, redirect: "manual", signal: AbortSignal.timeout(5000) });
    const to = new URL(r.headers.get("Location") || "/", ctx.publicHost), want = new URL(returnTo);
    // The server sends a session it doesn't accept back to /login, and an address it doesn't know somewhere else.
    if (to.origin !== want.origin || to.pathname !== want.pathname || !to.searchParams.get("sso_token")) return null;
    if (state) to.searchParams.set("state", state);
    return { location: to.toString(), cookies: r.headers.getSetCookie?.() ?? [] };
  } catch {
    return null;
  }
}

/** The page, filled in. `hasSession` saves someone who isn't signed in the wait for that answer. */
function authPage(request, ctx) {
  const html = injectAuthPageConfig(AUTH_PAGE, { dev: ctx.opts.dev, extraHosts: ctx.opts.extraHosts })
    .replace("/*__GRUDGE_HAS_SESSION__*/true", String(!!sessionOf(request)));
  return new Response(request.method === "HEAD" ? null : html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Grudge-Auth-Gateway": "id-gateway", ...securityHeaders() } });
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
  for (const key of ["app", "origin", "handoff", "api", "audience", "state", "scope", "client"]) {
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
    if (request.method === "GET" || request.method === "HEAD") {
      const path = plainPath(url.pathname), ctx = { upstreamBase, publicHost, opts: studioOpts };
      if (Object.hasOwn(ALIASES, path)) return new Response(null, { status: 302, headers: { Location: ALIASES[path] + url.search, "Cache-Control": "no-store" } });
      if (PAGE_PATHS.has(path)) {
        const back = await straightBack(request, url, ctx);
        if (!back) return authPage(request, ctx);
        const headers = new Headers({ Location: back.location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Grudge-Auth-Gateway": "id-gateway" });
        for (const c of back.cookies) headers.append("Set-Cookie", rewriteSetCookie(c));
        return new Response(null, { status: 302, headers });
      }
    }
    const mapped = mapUpstreamPath(url);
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

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  },
};
