/**
 * Who a sign-in really belongs to, asked from the provider itself.
 * Nothing a browser says about itself (id, username, email) is trusted without one of these.
 */
import { createPublicKey, type JsonWebKey } from "node:crypto";
import jwt from "jsonwebtoken";

export class ProofError extends Error {
  constructor(
    message: string,
    public status = 401,
  ) {
    super(message);
  }
}

type Fetcher = typeof fetch;

export type PuterProof = {
  id: string;
  username: string;
  /** Only when Puter says the address is confirmed. */
  email: string | null;
  /** The Puter app (site) the token was issued to, if it is an app token. */
  app: string | null;
};

/** Asks Puter who a token belongs to. The token is not stored or logged. */
export async function verifyPuterToken(token: unknown, get: Fetcher = fetch): Promise<PuterProof> {
  if (typeof token !== "string" || token.length < 20 || token.length > 8192 || /\s/.test(token)) {
    throw new ProofError("Sign in again at id.grudge-studio.com/login");
  }
  let res: Response;
  try {
    res = await get("https://api.puter.com/whoami", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
  } catch {
    throw new ProofError("Puter isn't answering. Try again, or use another way to sign in.", 503);
  }
  if (res.status === 401 || res.status === 403) throw new ProofError("Puter didn't accept this sign-in. Try again.");
  if (!res.ok) throw new ProofError("Puter isn't answering. Try again, or use another way to sign in.", 503);
  const who = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const id = typeof who?.uuid === "string" ? who.uuid : "";
  const username = typeof who?.username === "string" ? who.username : "";
  if (!id || !username) throw new ProofError("Puter didn't say who this is. Try again.");
  const confirmed = who?.email_confirmed === true || who?.email_confirmed === 1;
  return {
    id,
    username,
    email: confirmed && typeof who?.email === "string" ? who.email.trim().toLowerCase() || null : null,
    app: typeof who?.app_name === "string" ? who.app_name : null,
  };
}

export type ItchProof = { id: string; username: string; name: string | null };

/**
 * Swaps itch.io's one-time code for the player it belongs to. The code only works together with our client id and the
 * verifier this browser started with (PKCE), so a code made for another site or another person is refused by itch.io.
 * The token is used once to ask who it is, and is not stored or logged. https://itch.io/docs/api/oauth
 */
export async function verifyItchCode(
  o: { code: unknown; verifier: string; clientId: string; redirectUri: string },
  get: Fetcher = fetch,
): Promise<ItchProof> {
  if (typeof o.code !== "string" || !o.code || o.code.length > 2048) throw new ProofError("itch.io didn't confirm this sign-in. Try again.");
  const ask = async (url: string, init: RequestInit) => {
    const res = await get(url, { ...init, signal: AbortSignal.timeout(10_000), redirect: "error" }).catch(() => null);
    if (!res || res.status >= 500) throw new ProofError("itch.io isn't answering. Try again, or use another way to sign in.", 503);
    return res.ok ? ((await res.json().catch(() => null)) as Record<string, any> | null) : null;
  };
  const token = await ask("https://api.itch.io/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: o.code,
      code_verifier: o.verifier,
      redirect_uri: o.redirectUri,
      client_id: o.clientId,
    }),
  });
  if (typeof token?.access_token !== "string") throw new ProofError("itch.io didn't confirm this sign-in. Try again.");
  const who = (await ask("https://api.itch.io/profile", { headers: { Authorization: `Bearer ${token.access_token}` } }))?.user;
  const id = String(who?.id ?? "");
  if (!/^\d+$/.test(id) || typeof who.username !== "string" || !who.username.trim()) throw new ProofError("itch.io didn't say who this is. Try again.");
  return { id, username: who.username, name: typeof who.display_name === "string" ? who.display_name : null };
}

export const TELEGRAM_CLIENT_ID = "8680051064";
const TELEGRAM_ISSUER = "https://oauth.telegram.org";

export type TelegramProof = { id: string; username: string | null; name: string | null };

let telegramKeys: { at: number; keys: Array<JsonWebKey & { kid?: string }> } | null = null;

async function loadTelegramKeys(get: Fetcher, fresh: boolean) {
  if (!fresh && telegramKeys && Date.now() - telegramKeys.at < 3_600_000) return telegramKeys.keys;
  const res = await get(`${TELEGRAM_ISSUER}/.well-known/jwks.json`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const body = res?.ok ? ((await res.json().catch(() => null)) as { keys?: Array<JsonWebKey & { kid?: string }> } | null) : null;
  if (!body?.keys?.length) throw new ProofError("Telegram isn't answering. Try again, or use another way to sign in.", 503);
  telegramKeys = { at: Date.now(), keys: body.keys };
  return body.keys;
}

/** For tests. */
export function forgetTelegramKeys(): void {
  telegramKeys = null;
}

/** Checks Telegram's signature on a login token, then reads it. */
export async function verifyTelegramIdToken(idToken: unknown, get: Fetcher = fetch): Promise<TelegramProof> {
  const raw = typeof idToken === "string" ? idToken : "";
  const head = jwt.decode(raw, { complete: true });
  const kid = head && typeof head === "object" ? head.header.kid : undefined;
  if (!head || !kid) throw new ProofError("Invalid Telegram token");
  let jwk = (await loadTelegramKeys(get, false)).find((k) => k.kid === kid);
  if (!jwk) jwk = (await loadTelegramKeys(get, true)).find((k) => k.kid === kid);
  if (!jwk) throw new ProofError("Invalid Telegram token");
  let claims: Record<string, unknown>;
  try {
    claims = jwt.verify(raw, createPublicKey({ key: jwk, format: "jwk" }), {
      algorithms: ["RS256", "ES256"],
      issuer: TELEGRAM_ISSUER,
      clockTolerance: 60,
    }) as Record<string, unknown>;
  } catch {
    throw new ProofError("Telegram didn't confirm this sign-in. Try again.");
  }
  if (!claims.exp || String(claims.aud) !== TELEGRAM_CLIENT_ID) throw new ProofError("Unexpected Telegram token");
  const id = String(claims.id ?? "");
  if (!/^\d+$/.test(id)) throw new ProofError("Telegram user id missing", 400);
  return {
    id,
    username: typeof claims.preferred_username === "string" ? claims.preferred_username : null,
    name: typeof claims.name === "string" ? claims.name : null,
  };
}
