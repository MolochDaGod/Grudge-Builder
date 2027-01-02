import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { sanitizeApi } from "./index.js";

const PROD_ENV = {
  ENVIRONMENT: "production",
  UPSTREAM: "https://upstream.example.test",
  PUBLIC_HOST: "https://id.grudge-studio.com",
  AUTH_ALLOWED_RETURN_HOSTS: "",
};

let upstreamCalls;

beforeEach(() => {
  upstreamCalls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (target) => {
      upstreamCalls.push(String(target));
      return new Response("ok", { status: 200, headers: { "Content-Type": "text/plain" } });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function preflight(origin, env = PROD_ENV, path = "/api/auth/login") {
  return worker.fetch(
    new Request(`https://id.grudge-studio.com${path}`, {
      method: "OPTIONS",
      headers: { Origin: origin },
    }),
    env,
  );
}

describe("id-gateway CORS", () => {
  it("does not reflect attacker origins or send credentials", async () => {
    for (const origin of [
      "https://attacker-probe.workers.dev",
      "https://attacker.vercel.app",
      "https://grudge-studio.com.evil.com",
      "https://puter.com",
    ]) {
      const res = await preflight(origin);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    }
  });

  it("reflects wallet.grudge-studio.com exactly with credentials and Vary", async () => {
    const res = await preflight("https://wallet.grudge-studio.com");
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://wallet.grudge-studio.com");
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("honours env.AUTH_ALLOWED_RETURN_HOSTS as exact extra hosts", async () => {
    const without = await preflight("https://partner.example.com");
    expect(without.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const env = { ...PROD_ENV, AUTH_ALLOWED_RETURN_HOSTS: "partner.example.com" };
    const withExtra = await preflight("https://partner.example.com", env);
    expect(withExtra.headers.get("Access-Control-Allow-Origin")).toBe("https://partner.example.com");
    const sub = await preflight("https://sub.partner.example.com", env);
    expect(sub.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("rejects localhost in production (and when ENVIRONMENT is missing), allows it in explicit development", async () => {
    const prod = await preflight("http://localhost:5173");
    expect(prod.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const missing = await preflight("http://localhost:5173", { UPSTREAM: PROD_ENV.UPSTREAM });
    expect(missing.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const dev = await preflight("http://localhost:5173", { ...PROD_ENV, ENVIRONMENT: "development" });
    expect(dev.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
  });
});

const JWT = "header.payload.signature-long-enough";
const visit = (path, { cookie = `grudge_auth_token=${JWT}`, headers = {}, env = PROD_ENV } = {}) =>
  worker.fetch(new Request(`https://id.grudge-studio.com${path}`, { headers: { ...(cookie ? { Cookie: cookie } : {}), "Sec-Fetch-Dest": "document", ...headers } }), env);
const back = "https://games.grudge-studio.com/play";
const loginTo = (to, more = "") => `/login?redirect_uri=${encodeURIComponent(to)}${more}`;

describe("the page is served from here", () => {
  it("without asking the game server, for every address that shows it", async () => {
    for (const path of ["/", "/login", "/login/", "/auth", "/api/auth", "/api/auth/page", "/account", "/logout"]) {
      const res = await visit(path, { cookie: "" });
      expect(res.status, path).toBe(200);
      const html = await res.text();
      expect(html).toContain('id="view-choose"');
      expect(html).toContain("const maySignedIn = false ||");
      expect(html).toContain('"games.grudge-studio.com"');
      expect(html).not.toMatch(/__GRUDGE_/);
    }
    expect(upstreamCalls).toEqual([]);
  });

  it("tells the page when there may be a login, and old addresses lead to it", async () => {
    expect(await (await visit("/account")).text()).toContain("const maySignedIn = true ||");
    for (const [from, to] of [["/signup?app=x", "/login?app=x"], ["/profile", "/account"], ["/signout", "/logout"]]) {
      expect((await visit(from)).headers.get("Location")).toBe(to);
    }
  });

  it("still passes everything else on", async () => {
    await visit("/api/auth/providers");
    await visit("/auth/sso-check?return=x");
    await worker.fetch(new Request("https://id.grudge-studio.com/api/auth/login", { method: "POST", body: "{}" }), PROD_ENV);
    expect(upstreamCalls).toEqual(["https://upstream.example.test/api/auth/providers", "https://upstream.example.test/api/auth/sso-check?return=x", "https://upstream.example.test/api/auth/login"]);
  });
});

describe("someone already signed in", () => {
  const server = (answer) => {
    const asked = [];
    vi.stubGlobal("fetch", vi.fn(async (target, init) => { asked.push({ target: String(target), init }); return answer(String(target), init); }));
    return asked;
  };

  it("goes straight back to the app, with the state it sent", async () => {
    const asked = server(() => new Response(null, { status: 302, headers: { Location: `${back}?sso_token=${JWT}`, "Set-Cookie": "grudge_auth_token=new; Path=/" } }));
    const res = await visit(loginTo(back, "&state=abc"));
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("Location"));
    expect(to.origin + to.pathname).toBe(back);
    expect(to.searchParams.get("state")).toBe("abc");
    expect(res.headers.get("Set-Cookie")).toContain("Domain=.grudge-studio.com");
    expect(asked[0].target).toBe(`https://upstream.example.test/api/auth/sso-check?return=${encodeURIComponent(back)}`);
  });

  it("an app that names scopes gets a pass for those and never the login", async () => {
    const asked = server(() => Response.json({ pass: "the-pass", scopes: ["profile", "characters"], expiresIn: 900 }));
    const res = await visit(loginTo(back, "&scope=characters+profile+everything&state=s1&client=@racalvin/mass-producer"));
    const to = new URL(res.headers.get("Location"));
    expect(to.search).toBe("");
    expect(Object.fromEntries(new URLSearchParams(to.hash.slice(1)))).toEqual({ grudge_pass: "the-pass", grudge_scope: "profile characters", expires_in: "900", state: "s1" });
    expect(res.headers.get("Location")).not.toContain(JWT);
    expect(JSON.parse(asked[0].init.body)).toEqual({ game: "@racalvin/mass-producer", scopes: ["profile", "characters"] });
  });

  it("a damaged login cookie shows the page instead of an error", async () => {
    const asked = server(() => Response.json({}));
    const res = await visit(loginTo(back), { cookie: "grudge_auth_token=%" });
    expect(res.status).toBe(200);
    expect(asked.length).toBe(0);
  });

  it("a scope we don't know gets the smallest pass, never the login", async () => {
    const asked = server(() => Response.json({ pass: "p", scopes: ["profile"], expiresIn: 900 }));
    const res = await visit(loginTo(back, "&scope=profil"));
    expect(res.headers.get("Location")).not.toContain("sso_token");
    expect(JSON.parse(asked[0].init.body).scopes).toEqual(["profile"]);
  });

  it("sees the page when the login has run out, the server is down, or the app isn't known", async () => {
    for (const answer of [
      () => new Response(null, { status: 302, headers: { Location: `/login?redirect_uri=${encodeURIComponent(back)}` } }),
      () => new Response(null, { status: 302, headers: { Location: `https://grudgewarlords.com/?sso_token=${JWT}` } }),
      () => { throw new TypeError("fetch failed"); },
      () => new Response("no", { status: 500 }),
    ]) {
      server(answer);
      expect((await visit(loginTo(back))).status).toBe(200);
    }
    server(() => new Response("no", { status: 401 }));
    expect((await visit(loginTo(back, "&scope=profile"))).status).toBe(200);
  });

  it("is never sent to an address that isn't ours", async () => {
    const asked = server(() => Response.json({ pass: "p", scopes: ["profile"], expiresIn: 900 }));
    for (const bad of ["https://attacker-probe.vercel.app/cb", "//evil.example/cb", "/\\evil.example/cb", "https://evil.example@grudge-studio.com/cb", "https://grudge-studio.com@evil.example/cb", "https://grudge-studio.com.evil.com/cb", "http://localhost:5173/cb", "javascript:alert(1)"]) {
      for (const more of ["", "&scope=profile"]) expect((await visit(loginTo(bad, more))).status, bad).toBe(200);
    }
    expect(asked).toEqual([]);
  });

  it("sees the page in a login window, in a frame, and when the app asks for a fresh login", async () => {
    const asked = server(() => Response.json({}));
    expect((await visit(loginTo(back, "&origin=https://games.grudge-studio.com"))).status).toBe(200);
    expect((await visit(loginTo(back, "&prompt=login"))).status).toBe(200);
    expect((await visit(loginTo(back), { headers: { "Sec-Fetch-Dest": "iframe" } })).status).toBe(200);
    expect(asked).toEqual([]);
  });
});

describe("id-gateway api param sanitization", () => {
  const opts = { publicHost: "https://id.grudge-studio.com" };

  it("accepts same-origin (id.grudge-studio.com)", () => {
    const result = sanitizeApi("https://id.grudge-studio.com", opts);
    expect(result).toBe("https://id.grudge-studio.com");
  });

  it("accepts the canonical Railway API origin", () => {
    const result = sanitizeApi("https://grudge-api-production-0d46.up.railway.app", opts);
    expect(result).toBe("https://grudge-api-production-0d46.up.railway.app");
  });

  it("rejects attacker hosts", () => {
    for (const bad of [
      "https://evil.example/api",
      "https://grudge-api.evil.example/api",
      "https://grudge-studio.com.evil.com",
      "https://attacker.workers.dev",
    ]) {
      const result = sanitizeApi(bad, opts);
      expect(result).toBe("");
    }
  });

  it("rejects http downgrade of canonical host", () => {
    const result = sanitizeApi("http://grudge-api-production-0d46.up.railway.app", opts);
    expect(result).toBe("");
  });

  it("rejects userinfo tricks (evil@host)", () => {
    for (const bad of [
      "https://evil@grudge-api-production-0d46.up.railway.app",
      "https://user:pass@grudge-api-production-0d46.up.railway.app",
      "https://evil@id.grudge-studio.com",
    ]) {
      const result = sanitizeApi(bad, opts);
      expect(result).toBe("");
    }
  });

  it("rejects good host with evil userinfo (canonical@evil)", () => {
    const result = sanitizeApi("https://grudge-api-production-0d46.up.railway.app@evil.example", opts);
    expect(result).toBe("");
  });

  it("rejects percent-encoded variants", () => {
    const result = sanitizeApi("https://evil.example%2f@grudge-studio.com", opts);
    expect(result).toBe("");
  });

  it("rejects backslash tricks", () => {
    const result = sanitizeApi("https://grudge-studio.com\\@evil.example", opts);
    expect(result).toBe("");
  });

  it("rejects protocol-relative (//evil)", () => {
    const result = sanitizeApi("//evil.example/api", opts);
    expect(result).toBe("");
  });

  it("rejects non-443 port", () => {
    const result = sanitizeApi("https://grudge-api-production-0d46.up.railway.app:8080", opts);
    expect(result).toBe("");
  });

  it("rejects javascript: protocol", () => {
    const result = sanitizeApi("javascript:alert(1)", opts);
    expect(result).toBe("");
  });

  it("rejects data: protocol", () => {
    const result = sanitizeApi("data:text/html,<script>alert(1)</script>", opts);
    expect(result).toBe("");
  });

  it("returns empty string for empty input", () => {
    expect(sanitizeApi("", opts)).toBe("");
    expect(sanitizeApi(null, opts)).toBe("");
    expect(sanitizeApi(undefined, opts)).toBe("");
  });
});
