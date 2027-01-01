/**
 * Auth Routes — Grudge ID system
 *
 * Handles all authentication for grudgewarlords.com and any Grudge Studio app.
 * Every auth method converges to the same Grudge ID + JWT.
 *
 * Endpoints:
 *   POST /api/auth/puter             — Puter UUID login (also used for guest)
 *   POST /api/auth/wallet            — Solana wallet address login
 *   POST /api/auth/login             — Username + password
 *   POST /api/auth/register          — Create account with username + password
 *   GET  /api/auth/verify            — Verify JWT token
 *   GET  /api/auth/me                — Get full user profile from JWT
 *   POST /api/auth/puter-link        — Link Puter UUID to existing account
 *   POST /api/auth/spawn             — Verified Spawn player → same Grudge account
 *   POST /api/auth/spawn-link        — Link Spawn player onto the signed-in Grudge account
 *   GET  /api/auth/spawn-code         — Is "Log in with Spawn ID" switched on here?
 *   POST /api/auth/spawn-code/start   — One-time code the player sends to our agent in Spawn chat
 *   POST /api/auth/spawn-code/check   — Has Spawn told us who sent it? Logs in, or links when link:true
 *   GET  /api/auth/sso-check         — Cross-app SSO bootstrap (session → return URL)
 *   GET  /api/auth/discord/callback  — Discord OAuth callback
 *   GET/POST /api/auth/telegram/callback — Telegram Login Widget (@grudagamebot)
 *   GET  /api/auth/google/start      — Google OAuth (delegates to Puter SDK)
 *   POST /api/auth/phone/send        — Send SMS verification code
 *   POST /api/auth/phone/verify      — Verify SMS code and login
 */

import type { Express, NextFunction, Request, Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { db } from "../db";
import { users, accounts, characters, telegramLinks } from "@shared/schema";
import { eq, sql } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { verifyGrudgeJwt } from "../lib/grudgeJwt";
import crypto from "node:crypto";
import { storage } from "../storage";
import { buildScopedProfile } from "../lib/scopedProfile";
import { isFleetAllowedReturnUrl, resolveFleetReturnUrl } from "@shared/fleet/authReturn";
import { isStudioAdminRole, type StudioRole } from "@shared/fleet/adminAllowlist";
import { ProofError, verifyPuterToken, verifyTelegramIdToken, type PuterProof } from "../lib/providerProof";
import {
  ROLE_VERSION,
  confirmedEmailOf,
  isConfirmedSession,
  isReservedEmail,
  isReservedName,
  proofFor,
  roleOfSession,
  type SessionClaims,
} from "../lib/verifiedRole";
import {
  resolveDiscordGrudgeAccount,
  resolvePuterIdentity,
  stampPuterLink,
  setTypedEmail,
  findUserByPuterId,
  findUserByDiscordId,
  findUserByEmail,
  markHasPassword,
  stampDiscordLink,
  listLinkedProviders,
  asSchemaUser,
  fetchIdentityUserById,
  resolveSpawnGrudgeAccount,
  linkSpawnToGrudgeUser,
  readSpawnLink,
  SpawnLinkConflict,
  resolveTelegramGrudgeAccount,
  stampTelegramLink,
  type IdentityUser,
} from "../lib/identityLink";
import { verifySpawnToken, SpawnTokenError, type SpawnAccount } from "../lib/spawnIdentity";
import { SpawnCodeLogin } from "../lib/spawnCodeLogin";
import { registerAuthMethods } from "./authMethods";
import {
  verifyTelegramLoginWidget,
  telegramBotUsername,
} from "../lib/telegramLoginWidget";
import {
  createLinkChallenge,
  createLoginChallenge,
  originFromRequest,
  consumeSiwsChallenge,
  confirmLinkedWallet,
  persistLinkedWallet,
  findAccountIdByWalletAddress,
  listLinkedWallets,
} from "../services/walletAccess";
import type { LinkedWalletProvider } from "@shared/schema";
import {
  isStudioOrigin,
  validateReturnUrl,
} from "@shared/fleet/studioOrigins";
import { serverStudioOriginOpts } from "../studioOriginsEnv";
import { canonicalAuthPageQuery, injectAuthPageConfig } from "../authPageSanitize";

/** Prefer SESSION_SECRET (auth.ts) then JWT_SECRET / GRUDGE_JWT_SECRET — use first non-empty candidate only. */
const JWT_SECRET_CANDIDATES = [
  process.env.SESSION_SECRET,
  process.env.JWT_SECRET,
  process.env.GRUDGE_JWT_SECRET,
]
  .map((s) => s?.trim())
  .filter((s): s is string => !!s && s.length > 0);

const JWT_SECRET = JWT_SECRET_CANDIDATES[0] || "";
/**
 * Session JWT lifetime — max allowed “stay signed in” for fleet SSO.
 * Default **365d**. Override JWT_SESSION_TTL (capped at 365d).
 * One login on id.grudge-studio.com covers all *.grudge-studio.com apps.
 */
const JWT_EXPIRES = normalizeSessionTtl(process.env.JWT_SESSION_TTL || process.env.SESSION_TTL || "365d");
/** Cookie Max-Age seconds matching JWT_EXPIRES (default 365 days). */
const SESSION_MAX_AGE_SEC = ttlToSeconds(JWT_EXPIRES);
/** Cross-app handoff launch token (short-lived; bridges to full session). */
const LAUNCH_TTL = process.env.JWT_LAUNCH_TTL || "60m";
const LAUNCH_MAX_AGE_SEC = ttlToSeconds(LAUNCH_TTL);

/** Canonical Discord OAuth redirect — must match Discord Developer Portal + token exchange. */
function discordRedirectUri(): string {
  return (
    process.env.DISCORD_REDIRECT_URI ||
    "https://id.grudge-studio.com/auth/discord/callback"
  );
}

function normalizeSessionTtl(raw: string): string {
  const m = String(raw || "365d").trim().match(/^(\d+)\s*([smhd])$/i);
  if (!m) return "365d";
  const n = Math.max(1, parseInt(m[1], 10));
  const unit = m[2].toLowerCase();
  // Cap at 365 days (max product-allowed “remember me”)
  if (unit === "d" && n > 365) return "365d";
  if (unit === "h" && n > 365 * 24) return "365d";
  if (unit === "m" && n > 365 * 24 * 60) return "365d";
  if (unit === "s" && n > 365 * 24 * 60 * 60) return "365d";
  return `${n}${unit}`;
}

function ttlToSeconds(ttl: string): number {
  const m = String(ttl).trim().match(/^(\d+)\s*([smhd])$/i);
  if (!m) return 365 * 24 * 60 * 60;
  const n = parseInt(m[1], 10);
  switch (m[2].toLowerCase()) {
    case "s":
      return n;
    case "m":
      return n * 60;
    case "h":
      return n * 60 * 60;
    case "d":
    default:
      return n * 24 * 60 * 60;
  }
}

const STUDIO_ORIGIN_OPTS = serverStudioOriginOpts();

function requestBaseUrl(req: Request): string {
  const host = req.get("host") || "";
  if (host) {
    const xfProto = (req.get("x-forwarded-proto") || "").split(",")[0]?.trim();
    const proto = xfProto || req.protocol || "https";
    try {
      const origin = new URL(`${proto}://${host}`).origin;
      if (isStudioOrigin(origin, STUDIO_ORIGIN_OPTS)) return origin;
    } catch {
      /* ignore */
    }
  }
  return "https://id.grudge-studio.com";
}

function resolveSafeReturn(value: string | undefined, req: Request, fallback = ""): string {
  return validateReturnUrl(value || "", {
    base: requestBaseUrl(req),
    dev: STUDIO_ORIGIN_OPTS.dev,
    extraHosts: STUDIO_ORIGIN_OPTS.extraHosts,
    fallback,
  });
}

// ── Simple in-memory rate limiter (per-IP, resets every window) ──────

const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const RATE_MAX_AUTH = 20; // max auth attempts per window
const RATE_MAX_PHONE = 5; // max SMS sends per window
const RATE_MAX_TARGET = 30; // wrong passwords against one account per window
const CODE_MAX_TRIES = 6; // wrong tries before a phone code stops working

function rateLimit(key: string, max: number): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(key);
  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count++;
  return true;
}

function overLimit(key: string, max: number): boolean {
  const entry = rateLimitMap.get(key);
  return !!entry && Date.now() <= entry.resetAt && entry.count >= max;
}

// Forget what has run out, so made-up names and numbers can't fill the memory.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap) if (now > entry.resetAt) rateLimitMap.delete(key);
}, 5 * 60_000).unref();

function getClientIp(req: Request): string {
  return (
    (req.get("cf-connecting-ip") as string) ||
    (req.get("x-forwarded-for") as string)?.split(",")[0]?.trim() ||
    req.ip ||
    "unknown"
  );
}

// ── Grudge ID generator ─────────────────────────────────────────────

function generateGrudgeId(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `GRUDGE_${ts}${rand}`.slice(0, 20);
}

// ── Referral code generator (WERA- + 6 uppercase A-Z0-9) ───────────

function generateReferralCode(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = 'WERA-';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

async function generateUniqueReferralCode(): Promise<string> {
  let attempts = 0;
  while (attempts < 10) {
    const code = generateReferralCode();
    const [existing] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.referralCode, code))
      .limit(1);
    if (!existing) return code;
    attempts++;
  }
  throw new Error('Failed to generate unique referral code');
}

// ── Password hashing (native crypto.scrypt, no bcrypt dependency) ───

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, derived) => {
      if (err) reject(err);
      resolve(`${salt}:${derived.toString("hex")}`);
    });
  });
}

async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const [salt, key] = hash.split(":");
  if (!salt || !key) return false;
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, derived) => {
      if (err) reject(err);
      resolve(crypto.timingSafeEqual(Buffer.from(key, "hex"), derived));
    });
  });
}

// ── JWT helpers ──────────────────────────────────────────────────────

/**
 * `session` is a fresh one right after someone proved who they are, or the session being renewed. Older sessions can still
 * be renewed, but never carry studio rights.
 */
async function signToken(payload: { userId: string; grudgeId: string; username: string; session: SessionClaims }): Promise<string> {
  if (!JWT_SECRET) {
    throw new Error("JWT secret not configured (SESSION_SECRET, JWT_SECRET, or GRUDGE_JWT_SECRET required)");
  }
  const { rv, sp } = payload.session ?? {};
  const role: StudioRole = roleOfSession({ rv, sp, grudgeId: payload.grudgeId });
  const admin = isStudioAdminRole(role);
  return jwt.sign(
    {
      userId: payload.userId,
      grudgeId: payload.grudgeId,
      username: !admin && isReservedName(payload.username) ? "Player" : payload.username,
      email: await confirmedEmailOf(payload.userId),
      role,
      isAdmin: admin,
      ...(isConfirmedSession({ rv }) ? { rv: ROLE_VERSION, ...(sp ? { sp } : {}) } : {}),
    },
    JWT_SECRET,
    {
      expiresIn: JWT_EXPIRES as jwt.SignOptions["expiresIn"],
    },
  );
}

/**
 * Detect linked auth providers — prefer production link columns when present.
 * Falls back to username prefixes: puter:, wallet:, discord:, phone:, spawn:
 */
function detectProviders(username: string, identity?: IdentityUser | null): string[] {
  if (identity) return listLinkedProviders(identity);
  const providers: string[] = [];
  if (username.startsWith("puter:")) providers.push("puter");
  else if (username.startsWith("wallet:")) providers.push("phantom");
  else if (username.startsWith("discord:")) providers.push("discord");
  else if (username.startsWith("phone:")) providers.push("phone");
  else if (username.startsWith("spawn:")) providers.push("spawn");
  else providers.push("grudge");
  return providers;
}

async function buildAuthResponse(
  user: { id: string; username: string; grudgeId: string | null; email?: string | null },
  account: { id: string; walletAddress: string | null; grudgeId: string | null; displayName?: string | null } | null,
  opts: { session: SessionClaims; name?: string | null; identity?: IdentityUser | null },
) {
  const { name: puterUsername, identity } = opts;
  const grudgeId = user.grudgeId || account?.grudgeId || "";
  const providers = detectProviders(user.username, identity);
  // Display name: strip provider prefix for display
  const displayName =
    (account as any)?.displayName ||
    puterUsername ||
    identity?.display_name ||
    identity?.puter_username ||
    identity?.discord_username ||
    (user.username.includes(":") ? user.username.split(":").slice(1).join(":") : user.username);
  const role = roleOfSession({ ...opts.session, grudgeId });
  const token = await signToken({
    userId: user.id,
    grudgeId,
    username: displayName,
    session: opts.session,
  });

  return {
    success: true,
    token,
    sessionToken: token,
    grudgeId,
    username: displayName,
    userId: user.id,
    role,
    isAdmin: isStudioAdminRole(role),
    user: {
      id: user.id,
      grudgeId,
      username: displayName,
      displayName,
      walletAddress: account?.walletAddress || null,
      providers,
      role,
      isAdmin: isStudioAdminRole(role),
      email: user.email || null,
    },
  };
}

// ── Ensure account row exists for a user ─────────────────────
// Delegates to the canonical storage.getOrCreateAccountForUser so Grudge ID
// generation, Crossmint wallet creation, and account defaults are consistent
// across auth routes AND the rest of the app (characters, inventory, etc.).

async function ensureAccount(userId: string) {
  return storage.getOrCreateAccountForUser(userId);
}

const PROFILE_COMPLETE_KEY = "grudge_profile_complete:";

function puterUsernameKey(puterId: string): string {
  return `puter:${puterId}`;
}

function isAutoUsername(username: string): boolean {
  const u = String(username || "").trim();
  if (!u) return true;
  return (
    u.startsWith("puter:") ||
    u.startsWith("Puter_") ||
    u.startsWith("guest_") ||
    u.startsWith("Guest_") ||
    u.startsWith("wallet:") ||
    u.startsWith("discord:") ||
    u.startsWith("phone:") ||
    u.startsWith("spawn:") ||
    u.startsWith("telegram:") ||
    u.startsWith("google:") ||
    u.startsWith("github:") ||
    /^puter_[a-f0-9]+$/i.test(u) ||
    /^guest_[a-f0-9]+$/i.test(u)
  );
}

/**
 * Human-facing account name already present in account DB / SSO provider.
 * Fleet practice: never force a second "name" form when username/displayName exists.
 */
function resolveAccountDisplayName(
  user: { username: string },
  account: { displayName?: string | null } | null | undefined,
  extras: Array<string | null | undefined> = [],
): string {
  const candidates = [
    account?.displayName,
    ...extras,
    user.username.includes(":")
      ? user.username.split(":").slice(1).join(":")
      : user.username,
  ];
  for (const raw of candidates) {
    const s = typeof raw === "string" ? raw.trim() : "";
    if (!s || isAutoUsername(s)) continue;
    // Prefer provider-looking human handles (3+ chars, not a UUID-ish blob)
    if (s.length >= 2 && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s)) return s.slice(0, 48);
  }
  // Last resort: strip provider prefix even if "auto"
  const fallback = user.username.includes(":")
    ? user.username.split(":").slice(1).join(":")
    : user.username;
  return (fallback || "Player").slice(0, 48);
}

function hasClaimedUsername(
  user: { username: string },
  account: { displayName?: string | null } | null | undefined,
  extras: Array<string | null | undefined> = [],
): boolean {
  const name = resolveAccountDisplayName(user, account, extras);
  return !!name && !isAutoUsername(name) && name.length >= 2;
}

function markProfileComplete(userId: string) {
  rateLimitMap.set(`${PROFILE_COMPLETE_KEY}${userId}`, {
    count: 1,
    resetAt: Date.now() + 365 * 24 * 60 * 60 * 1000,
  });
}

function setSessionCookie(res: Response, token: string) {
  const maxAge = SESSION_MAX_AGE_SEC;
  const secure =
    process.env.NODE_ENV === "production" || process.env.FORCE_SECURE_COOKIES === "1"
      ? "; Secure"
      : "";
  // Host-only on Railway; id-gateway rewrites Domain=.grudge-studio.com for studio-wide SSO.
  res.setHeader(
    "Set-Cookie",
    `grudge_auth_token=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`,
  );
}

function readSessionToken(req: Request): string | null {
  const authHeader = req.get("Authorization") || req.get("X-Session-Token") || "";
  if (authHeader.startsWith("Bearer ")) return authHeader.slice(7);
  if (authHeader) return authHeader;
  const cookie = req.get("Cookie") || "";
  const match = cookie.match(/(?:^|;\s*)grudge_auth_token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function trySessionUserId(req: Request): string | null {
  const token = readSessionToken(req);
  if (!token) return null;
  if (!token || !JWT_SECRET) return null;
  try {
    const payload = verifyGrudgeJwt(token, JWT_SECRET) as { userId?: string; sub?: string };
    return payload.userId || (payload.sub != null ? String(payload.sub) : null);
  } catch {
    return null;
  }
}

/** Who asked to connect Discord, from our own signed state. */
function readDiscordLinkState(state: unknown): string | null {
  if (typeof state !== "string" || !JWT_SECRET || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(state)) return null;
  try {
    const s = jwt.verify(state, JWT_SECRET, { algorithms: ["HS256"] }) as { type?: string; linkTo?: string };
    return s.type === "discord-link" && s.linkTo ? s.linkTo : null;
  } catch {
    return null;
  }
}

async function fetchDiscordUser(code: string) {
  const { DISCORD_CLIENT_ID: client_id = "", DISCORD_CLIENT_SECRET: client_secret = "" } = process.env;
  const token = await fetch("https://discord.com/api/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id, client_secret, grant_type: "authorization_code", code, redirect_uri: discordRedirectUri() }),
  }).then((r) => r.json() as Promise<{ access_token?: string }>);
  if (!token.access_token) return null;
  const who = (await fetch("https://discord.com/api/users/@me", { headers: { Authorization: `Bearer ${token.access_token}` } }).then((r) =>
    r.json(),
  )) as { id?: string; username?: string; global_name?: string; email?: string; verified?: boolean };
  return who.id ? { ...who, id: who.id } : null;
}

function clearSessionCookie(res: Response) {
  const secure = process.env.NODE_ENV === "production" || process.env.FORCE_SECURE_COOKIES === "1" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `grudge_auth_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);
}

/** The signed session that came with this request, if there is one. */
function readSession(req: Request): SessionClaims {
  const token = readSessionToken(req);
  if (!token || !JWT_SECRET) return null;
  try {
    return verifyGrudgeJwt(token, JWT_SECRET) as SessionClaims;
  } catch {
    return null;
  }
}

/** A session that starts now, with someone who has just proved who they are. */
const freshSession = (proof: string | null = null): SessionClaims => ({ rv: ROLE_VERSION, sp: proof });

async function findUserForPasswordLogin(identifier: string) {
  const raw = String(identifier || "").trim();
  if (!raw) return null;
  const [byName] = await db.select().from(users).where(eq(users.username, raw)).limit(1);
  if (byName) return byName;
  if (raw.includes("@")) {
    const [byEmail] = await db
      .select()
      .from(users)
      .where(eq(users.email, raw.toLowerCase()))
      .limit(1);
    if (byEmail) return byEmail;
  }
  if (/^GRUDGE_/i.test(raw)) {
    const gid = raw.toUpperCase();
    const [byGid] = await db.select().from(users).where(eq(users.grudgeId, gid)).limit(1);
    if (byGid) return byGid;
    const [acct] = await db.select().from(accounts).where(eq(accounts.grudgeId, gid)).limit(1);
    if (acct?.userId) {
      const [u] = await db.select().from(users).where(eq(users.id, acct.userId)).limit(1);
      if (u) return u;
    }
  }
  return null;
}

function normalizeWalletProvider(raw: unknown): LinkedWalletProvider {
  const p = String(raw || "").toLowerCase();
  if (p === "phantom" || p === "solflare" || p === "backpack") return p;
  return "other";
}

function resolveReturnUrl(req: Request): string {
  const fromQuery = resolveFleetReturnUrl(
    req.query as Record<string, string | string[] | undefined>,
    "",
    { base: requestBaseUrl(req), dev: STUDIO_ORIGIN_OPTS.dev, extraHosts: STUDIO_ORIGIN_OPTS.extraHosts },
  );
  if (fromQuery) return fromQuery;
  const referer = req.get("referer") || req.get("origin") || "";
  const safeReferer = resolveSafeReturn(referer, req, "");
  if (safeReferer && isFleetAllowedReturnUrl(safeReferer, STUDIO_ORIGIN_OPTS)) {
    try {
      const u = new URL(safeReferer);
      return `${u.origin}/`;
    } catch {
      /* fall through */
    }
  }
  return "https://grudgewarlords.com/";
}

/**
 * Append dual handoff params for maximum satellite compatibility:
 * - sso_token / token: full session JWT (apps that store Bearer directly)
 * - grudge_token: short launch JWT (apps that call grudge-bridge / session/exchange)
 * Long-lived session also goes in the hash fragment to reduce referrer leakage.
 */
function appendSsoParams(
  returnUrl: string,
  ssoToken: string,
  grudgeId: string,
  username: string,
  launchToken?: string,
): string {
  try {
    const u = new URL(returnUrl);
    u.searchParams.set("sso_token", ssoToken);
    u.searchParams.set("token", ssoToken);
    if (launchToken) u.searchParams.set("grudge_token", launchToken);
    if (grudgeId) {
      u.searchParams.set("grudge_id", grudgeId);
      u.searchParams.set("grudgeId", grudgeId);
    }
    if (username) {
      u.searchParams.set("username", username);
      u.searchParams.set("grudge_username", username);
    }
    // Prefer hash for long-lived session (not sent to intermediate servers)
    const hp = new URLSearchParams(u.hash.startsWith("#") ? u.hash.slice(1) : u.hash);
    hp.set("sso_token", ssoToken);
    if (launchToken) hp.set("grudge_token", launchToken);
    if (grudgeId) hp.set("grudge_id", grudgeId);
    u.hash = hp.toString();
    return u.toString();
  } catch {
    const sep = returnUrl.includes("?") ? "&" : "?";
    const launch = launchToken ? `&grudge_token=${encodeURIComponent(launchToken)}` : "";
    return `${returnUrl}${sep}sso_token=${encodeURIComponent(ssoToken)}&token=${encodeURIComponent(ssoToken)}${launch}&grudge_id=${encodeURIComponent(grudgeId)}&username=${encodeURIComponent(username)}`;
  }
}

async function buildSsoUserPayload(
  user: { id: string; username: string; grudgeId: string | null; email?: string | null },
  account: { grudgeId?: string | null; displayName?: string | null; gbuxBalance?: number | null; avatarUrl?: string | null } | null,
  opts: { isNew: boolean; puterUsername?: string | null; session: SessionClaims },
) {
  const grudgeId = user.grudgeId || account?.grudgeId || "";
  const displayName = resolveAccountDisplayName(user, account, [opts.puterUsername]);
  const profileComplete = rateLimitMap.has(`${PROFILE_COMPLETE_KEY}${user.id}`);
  // Fleet practice: if account DB (or SSO provider) already has a real username,
  // do NOT force a "choose name" step — games use accounts.displayName / users.username.
  const claimed = hasClaimedUsername(user, account, [opts.puterUsername]);
  if (claimed && !profileComplete) {
    markProfileComplete(user.id);
  }
  const needsProfile =
    !profileComplete &&
    !claimed &&
    (opts.isNew || isAutoUsername(user.username));

  const role = roleOfSession({ ...opts.session, grudgeId });
  return {
    id: user.id,
    username: displayName,
    grudgeId,
    displayName,
    avatarUrl: account?.avatarUrl || null,
    gbuxBalance: account?.gbuxBalance ?? 0,
    role,
    isAdmin: isStudioAdminRole(role),
    needsProfile,
    isNew: opts.isNew,
    email: user.email || null,
  };
}

/**
 * Scoped Puter → Grudge ID resolution (single-account SSOT):
 * 1) match by puter_user_id / puter:<uuid>
 * 2) else match by email (links Discord/password admin → same grudge_id)
 * 3) else create linked Puter + Grudge ID
 * Always stamps puter_* link columns on the resolved user.
 */
async function resolvePuterGrudgeAccount(
  proof: PuterProof,
): Promise<{ user: typeof users.$inferSelect; account: Awaited<ReturnType<typeof ensureAccount>>; isNew: boolean }> {
  const { user: identity, isNew } = await resolvePuterIdentity({
    puterId: proof.id,
    puterUsername: proof.username,
    email: proof.email,
  });
  const puterUsername = proof.username;
  let user = asSchemaUser(identity);

  let account = await ensureAccount(user.id);
  // Prefer real Puter/handle username as account displayName (not puter:uuid)
  const display = puterUsername?.trim() || undefined;
  if (display && !isAutoUsername(display) && (!account.displayName || isAutoUsername(account.displayName))) {
    await storage.updateAccount(account.id, { displayName: display });
    account = { ...account, displayName: display };
    markProfileComplete(user.id);
  } else if (account.displayName && !isAutoUsername(account.displayName)) {
    markProfileComplete(user.id);
  }

  // Keep accounts.grudge_id aligned with users.grudge_id (not display names)
  if (user.grudgeId && account.grudgeId && account.grudgeId !== user.grudgeId) {
    const accGid = String(account.grudgeId);
    if (!accGid.startsWith("GRUDGE_") || accGid === "GRUDACHAIN" || accGid.startsWith("puter_")) {
      try {
        await storage.updateAccount(account.id, { grudgeId: user.grudgeId } as any);
        account = { ...account, grudgeId: user.grudgeId };
      } catch {
        /* column/type variance — non-fatal */
      }
    }
  }

  if (!user.grudgeId && account.grudgeId && String(account.grudgeId).startsWith("GRUDGE_")) {
    await db.update(users).set({ grudgeId: account.grudgeId }).where(eq(users.id, user.id));
    user = { ...user, grudgeId: account.grudgeId };
  }

  return { user, account, isNew };
}

function mintLaunchToken(userId: string, grudgeId: string, audience: string, session: SessionClaims): string {
  if (!JWT_SECRET) {
    throw new Error("JWT secret not configured (SESSION_SECRET, JWT_SECRET, or GRUDGE_JWT_SECRET required)");
  }
  return jwt.sign(
    {
      type: "launch",
      userId,
      grudgeId,
      aud: audience,
      ...(isConfirmedSession(session) ? { rv: ROLE_VERSION, ...(session?.sp ? { sp: session.sp } : {}) } : {}),
    },
    JWT_SECRET,
    { expiresIn: LAUNCH_TTL as jwt.SignOptions["expiresIn"] },
  );
}

// ── Register routes ──────────────────────────────────────────────────

function authAssetPath(file: string): string {
  const candidates = [
    path.join(process.cwd(), "server", "templates", file),
    path.join(process.cwd(), "dist", "templates", file),
    path.join(process.cwd(), "client", "public", file),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

export function registerAuthRoutes(app: Express) {

  /** Shared browser entry → Grudge ID HTML page (preserves app + return aliases). */
  function redirectToAuthPage(req: Request, res: Response): void {
    const q = new URLSearchParams();
    const redirect =
      resolveFleetReturnUrl(
        req.query as Record<string, string | string[] | undefined>,
        "",
        { base: requestBaseUrl(req), dev: STUDIO_ORIGIN_OPTS.dev, extraHosts: STUDIO_ORIGIN_OPTS.extraHosts },
      ) ||
      resolveSafeReturn(req.query.redirect_uri as string, req, "") ||
      resolveSafeReturn(req.query.redirect as string, req, "") ||
      resolveSafeReturn(req.query.return_to as string, req, "") ||
      resolveSafeReturn(req.query.return as string, req, "") ||
      resolveSafeReturn(req.query.returnUrl as string, req, "");
    // Dual-write: fleet apps use redirect_uri; auth-page historically used redirect
    if (redirect) {
      q.set("redirect_uri", redirect);
      q.set("redirect", redirect);
    }
    if (req.query.app) q.set("app", String(req.query.app));
    if (req.query.api) q.set("api", String(req.query.api));
    if (req.query.origin) {
      const safeOrigin = resolveSafeReturn(String(req.query.origin), req, "");
      if (safeOrigin) q.set("origin", new URL(safeOrigin).origin);
    }
    if (req.query.handoff) q.set("handoff", String(req.query.handoff));
    const dest = "/api/auth/page" + (q.toString() ? `?${q.toString()}` : "");
    res.redirect(302, dest);
  }

  // ── GET /login — canonical Grudge ID entry (id.grudge-studio.com) ──
  app.get("/login", redirectToAuthPage);

  // ── GET /auth — legacy entry → Grudge ID sign-in page ──
  app.get("/auth", redirectToAuthPage);

  /**
   * GET /api/auth — bare path (no subroute).
   * Fleet callers sometimes hit `/api/auth?app=…&redirect=…` (WCS / grudgewarlords).
   * Without this, Railway 404s with "API route not found".
   * Always send them to the sign-in HTML page.
   */
  app.get("/api/auth", redirectToAuthPage);
  app.get("/api/auth/", redirectToAuthPage);

  // ── GET /auth/sso-check — legacy alias (id.grudge-studio.com /auth/*) ──
  app.get("/auth/sso-check", (req: Request, res: Response) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(req.query)) {
      if (typeof value === "string") q.set(key, value);
    }
    const dest = "/api/auth/sso-check" + (q.toString() ? `?${q.toString()}` : "");
    res.redirect(302, dest);
  });

  /**
   * GET /api/auth/sso-check
   * Cross-app SSO bootstrap: if the browser already has a Grudge session,
   * mint a fresh JWT and redirect back to `return` with ?sso_token=…
   * Otherwise send the user to the Grudge ID sign-in page.
   */
  app.get("/api/auth/sso-check", async (req: Request, res: Response) => {
    const returnUrl = resolveReturnUrl(req);
    const token = readSessionToken(req);

    // Dual-write redirect_uri + redirect so id-gateway rewrites never drop return
    const loginFallback = `/login?redirect_uri=${encodeURIComponent(returnUrl)}&redirect=${encodeURIComponent(returnUrl)}`;

    if (!token) {
      return res.redirect(302, loginFallback);
    }

    if (!JWT_SECRET) {
      return res.status(500).send("Authentication not configured");
    }

    try {
      const payload = verifyGrudgeJwt(token, JWT_SECRET) as {
        userId?: string;
        grudgeId?: string;
        username?: string;
        rv?: number;
        sp?: string;
      };
      if (!payload.userId) {
        return res.redirect(302, loginFallback);
      }

      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.id, payload.userId))
        .limit(1);
      if (!user) {
        return res.redirect(302, loginFallback);
      }

      const [account] = await db
        .select()
        .from(accounts)
        .where(eq(accounts.userId, user.id))
        .limit(1);
      const displayName =
        account?.displayName ||
        payload.username ||
        (user.username.includes(":")
          ? user.username.split(":").slice(1).join(":")
          : user.username);
      const grudgeId = user.grudgeId || account?.grudgeId || payload.grudgeId || "";
      const ssoToken = await signToken({
        userId: user.id,
        grudgeId,
        username: displayName,
        session: payload,
      });
      // Dual handoff: full session + short launch for bridge-based satellites
      let launchToken = "";
      try {
        const aud = new URL(returnUrl).origin;
        launchToken = mintLaunchToken(user.id, grudgeId, aud, payload);
      } catch {
        /* ignore */
      }
      setSessionCookie(res, ssoToken);
      res.redirect(302, appendSsoParams(returnUrl, ssoToken, grudgeId, displayName, launchToken));
    } catch {
      res.redirect(302, loginFallback);
    }
  });

  // ── GET /api/auth/page — Grudge ID sign-in UI (id.grudge-studio.com) ──
  const serveAuthPage = (req: Request, res: Response) => {
    // Always use the validated template from server/templates (never static fallbacks)
    const templatePath = path.join(process.cwd(), "server", "templates", "auth-page.html");
    const distTemplatePath = path.join(process.cwd(), "dist", "templates", "auth-page.html");
    const pagePath = fs.existsSync(templatePath) ? templatePath : distTemplatePath;
    
    if (!fs.existsSync(pagePath)) {
      return res.status(503).send("Auth page unavailable");
    }
    // Validate return/origin aliases against the exact studio allowlist; keep
    // every other param. Order-insensitive, so the id-gateway never loops.
    const canonical = canonicalAuthPageQuery(req.url.split("?")[1] || "", {
      base: requestBaseUrl(req),
      dev: STUDIO_ORIGIN_OPTS.dev,
      extraHosts: STUDIO_ORIGIN_OPTS.extraHosts,
    });
    if (canonical.changed) {
      const dest = req.path + (canonical.query ? `?${canonical.query}` : "");
      return res.redirect(302, dest);
    }

    res.setHeader("Cache-Control", "no-store, must-revalidate");
    const html = injectAuthPageConfig(fs.readFileSync(pagePath, "utf8"), STUDIO_ORIGIN_OPTS);
    res.type("html").send(html);
  };
  app.get("/api/auth/page", serveAuthPage);
  app.get("/account", serveAuthPage);
  app.get("/account/", serveAuthPage);

  const serveAuthFavicon = (file: string, type: string) => (_req: Request, res: Response) => {
    const iconPath = authAssetPath(file);
    if (!fs.existsSync(iconPath)) {
      return res.status(404).end();
    }
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.type(type).sendFile(iconPath);
  };

  app.get("/favicon.png", serveAuthFavicon("favicon.png", "png"));
  app.get("/favicon.ico", serveAuthFavicon("favicon.ico", "x-icon"));
  // Brand mark (helmet medallion) for id.grudge-studio.com login UI + oauth row
  app.get("/grudge-id-logo.png", serveAuthFavicon("grudge-id-logo.png", "png"));
  app.get("/brand/logo.png", serveAuthFavicon("grudge-id-logo.png", "png"));
  // Full-page / modal backdrop — Racalvin The Pirate King
  app.get("/auth-bg-racalvin.jpg", serveAuthFavicon("auth-bg-racalvin.jpg", "jpeg"));
  app.get("/brand/auth-bg.jpg", serveAuthFavicon("auth-bg-racalvin.jpg", "jpeg"));

  // Fleet embed modal (id.grudge-studio.com / grudge-auth-modal.js) — login tool for all satellites
  const serveEmbedAsset = (file: string, mime: string) => (_req: Request, res: Response) => {
    const assetPath = authAssetPath(file);
    if (!fs.existsSync(assetPath)) {
      return res.status(404).end();
    }
    res.setHeader("Cache-Control", "public, max-age=3600");
    // Explicit MIME — never let Express/sendFile map .js → application/octet-stream
    res.setHeader("Content-Type", mime);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(fs.readFileSync(assetPath));
  };
  app.get(
    "/grudge-auth-modal.js",
    serveEmbedAsset("grudge-auth-modal.js", "application/javascript; charset=utf-8"),
  );
  app.get(
    "/grudge-auth-modal.css",
    serveEmbedAsset("grudge-auth-modal.css", "text/css; charset=utf-8"),
  );
  // Fleet modular login (redirect / popup / modal) — same file as client/public bootstrap
  // CRITICAL: browsers refuse script if Content-Type is application/octet-stream (strict MIME).
  app.get("/grudge-game-bootstrap.js", (req: Request, res: Response) => {
    const candidates = [
      path.join(process.cwd(), "client", "public", "grudge-game-bootstrap.js"),
      path.join(process.cwd(), "server", "templates", "grudge-game-bootstrap.js"),
      path.join(process.cwd(), "dist", "templates", "grudge-game-bootstrap.js"),
    ];
    const assetPath = candidates.find((p) => fs.existsSync(p));
    if (!assetPath) return res.status(404).end();
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Prefer send over sendFile so Express mime lookup cannot override to octet-stream
    res.send(fs.readFileSync(assetPath, "utf8"));
  });

  // ── Rate-limit middleware for auth routes ────────────────────────────
  const authRateLimit = (req: Request, res: Response, next: Function) => {
    const ip = getClientIp(req);
    if (!rateLimit(`auth:${ip}`, RATE_MAX_AUTH)) {
      return res.status(429).json({ success: false, error: "Too many requests. Try again later." });
    }
    next();
  };

  /**
   * POST /api/auth/puter
   * Puter UUID login — creates account if new. Also handles guest logins
   * (puterUuid starts with "guest_").
   */
  /** SPA clients (e.g. ui.grudge-studio.com) use this for silent re-auth: returns JWT in JSON body. */
  app.post("/api/auth/puter", authRateLimit, async (req: Request, res: Response) => {
    try {
      const proof = await verifyPuterToken(req.body?.puterToken);
      const { user, account, isNew } = await resolvePuterGrudgeAccount(proof);
      const response = await buildAuthResponse(user, account, { session: freshSession(proofFor({ puterUsername: proof.username, email: proof.email })), name: proof.username });
      setSessionCookie(res, response.token);
      res.json({ ...response, isNew });
    } catch (e: unknown) {
      proofFailure(res, e, "Auth/Puter");
    }
  });

  /** One answer for every sign-in that a provider did not confirm. */
  function proofFailure(res: Response, e: unknown, where: string) {
    if (e instanceof ProofError) {
      return res.status(e.status).json({ success: false, error: e.message, hint: "https://id.grudge-studio.com/login" });
    }
    console.error(`[${where}]`, e instanceof Error ? e.message : "failed");
    return res.status(500).json({ success: false, error: "Sign-in failed. Try again." });
  }

  function readSpawnBearer(req: Request): string {
    const header = String(req.get("X-Spawn-Token") || "").trim();
    if (header) return header;
    const bodyToken = req.body?.token || req.body?.spawnToken;
    if (typeof bodyToken === "string" && bodyToken.trim()) return bodyToken.trim();
    const auth = req.get("Authorization") || "";
    if (/^Bearer\s+sak_/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
    return "";
  }

  async function buildSpawnAuthBody(
    identityUser: IdentityUser,
    spawn: SpawnAccount,
    isNew: boolean,
    /** When linking: the session that asked for it, so it keeps what it had. */
    session: SessionClaims = freshSession(),
  ) {
    const user = asSchemaUser(identityUser);
    let account = await ensureAccount(user.id);
    const display = (spawn.name || spawn.username).trim();
    if (display && !isAutoUsername(display) && (!account.displayName || isAutoUsername(account.displayName))) {
      await storage.updateAccount(account.id, { displayName: display });
      account = { ...account, displayName: display };
    }
    const heroes = await db
      .select({
        id: characters.id,
        name: characters.name,
        era: characters.gameEra,
        grudgeCode: characters.grudgeCode,
        level: characters.level,
        active: characters.activeForEra,
      })
      .from(characters)
      .where(eq(characters.userId, user.id));
    const response = await buildAuthResponse(user, account, { session, name: display, identity: identityUser });
    return {
      ...response,
      isNew,
      spawn: {
        userId: spawn.userId,
        username: spawn.username,
        handle: spawn.handle,
        name: spawn.name,
      },
      account: {
        id: account?.id || null,
        grudgeId: response.grudgeId,
        displayName: response.username,
      },
      characters: heroes.slice(0, 32),
    };
  }

  /**
   * POST /api/auth/spawn
   * Player proves a Spawn account with their own token. We ask Spawn who they are,
   * then return the Grudge account already linked to that Spawn id (or open one).
   * The Spawn token is not stored.
   */
  const spawnLogin = async (req: Request, res: Response) => {
    try {
      const spawnToken = readSpawnBearer(req);
      if (!spawnToken) {
        return res.status(400).json({ success: false, error: "Spawn token required" });
      }
      const spawn = await verifySpawnToken(spawnToken);
      const { user, isNew } = await resolveSpawnGrudgeAccount(spawn);
      const body = await buildSpawnAuthBody(user, spawn, isNew);
      setSessionCookie(res, body.token);
      res.json(body);
    } catch (e: unknown) {
      if (e instanceof SpawnTokenError) {
        return res.status(e.status).json({ success: false, error: e.message });
      }
      console.error("[Auth/Spawn]", e instanceof Error ? e.message : "failed");
      res.status(500).json({ success: false, error: "Spawn sign-in failed" });
    }
  };
  app.post("/api/auth/spawn", authRateLimit, spawnLogin);
  app.post("/auth/spawn", authRateLimit, spawnLogin);

  /**
   * POST /api/auth/spawn-link
   * Signed-in Grudge account + that person's Spawn token. Does not open a second account.
   */
  const spawnLink = async (req: Request, res: Response) => {
    try {
      const session = readSessionToken(req);
      if (!session || !JWT_SECRET) {
        return res.status(401).json({ success: false, error: "Not authenticated" });
      }
      const payload = verifyGrudgeJwt(session, JWT_SECRET) as { userId?: string };
      if (!payload.userId) {
        return res.status(401).json({ success: false, error: "Not authenticated" });
      }
      const spawnToken = readSpawnBearer(req);
      if (!spawnToken) {
        return res.status(400).json({ success: false, error: "Spawn token required" });
      }
      const spawn = await verifySpawnToken(spawnToken);
      const user = await linkSpawnToGrudgeUser(payload.userId, spawn);
      const body = await buildSpawnAuthBody(user, spawn, false, readSession(req));
      setSessionCookie(res, body.token);
      res.json(body);
    } catch (e: unknown) {
      if (e instanceof SpawnLinkConflict) {
        return res.status(409).json({
          success: false,
          error: "This Spawn player is already linked to a different Grudge account",
        });
      }
      if (e instanceof SpawnTokenError) {
        return res.status(e.status).json({ success: false, error: e.message });
      }
      console.error("[Auth/Spawn-link]", e instanceof Error ? e.message : "failed");
      res.status(500).json({ success: false, error: "Spawn link failed" });
    }
  };
  app.post("/api/auth/spawn-link", authRateLimit, spawnLink);
  app.post("/auth/spawn-link", authRateLimit, spawnLink);

  // ── "Log in with Spawn ID": a one-time code sent in Spawn's chat ─────
  const spawnCodes = new SpawnCodeLogin(String(process.env.SPAWN_LOGIN_AGENT_TOKEN || "").trim());

  app.get("/api/auth/spawn-code", (_req: Request, res: Response) => {
    res.json({ enabled: spawnCodes.enabled });
  });

  app.post("/api/auth/spawn-code/start", authRateLimit, async (_req: Request, res: Response) => {
    if (!spawnCodes.enabled) return res.status(501).json({ success: false, error: "Spawn ID login isn't set up yet" });
    try {
      res.json({ success: true, ...(await spawnCodes.start()) });
    } catch (e: unknown) {
      console.error("[Auth/Spawn-code/start]", e instanceof Error ? e.message : "failed");
      res.status(502).json({ success: false, error: "Spawn isn't answering. Try again in a minute." });
    }
  });

  app.post("/api/auth/spawn-code/check", async (req: Request, res: Response) => {
    // A waiting page asks every 3 seconds for up to 10 minutes, so this needs more room than authRateLimit.
    if (!rateLimit(`spawncode:${getClientIp(req)}`, 600)) {
      return res.status(429).json({ success: false, error: "Too many requests. Try again later." });
    }
    try {
      // Linking needs the session before the code is used up, so a failed check doesn't waste it.
      const linkTo = req.body?.link === true ? trySessionUserId(req) : null;
      if (req.body?.link === true && !linkTo) return res.status(401).json({ success: false, error: "Not authenticated" });
      const result = await spawnCodes.check(req.body?.secret);
      if (result.status === "refused") return res.status(403).json({ success: false, status: result.status, error: result.error });
      if (result.status !== "done") return res.json({ success: true, status: result.status });
      const found = linkTo
        ? { user: await linkSpawnToGrudgeUser(linkTo, result.spawn), isNew: false }
        : await resolveSpawnGrudgeAccount(result.spawn);
      const body = await buildSpawnAuthBody(found.user, result.spawn, found.isNew, linkTo ? readSession(req) : undefined);
      setSessionCookie(res, body.token);
      res.json({ ...body, status: "done" });
    } catch (e: unknown) {
      if (e instanceof SpawnLinkConflict) {
        return res.status(409).json({ success: false, status: "refused", error: "This Spawn player is already linked to a different Grudge account" });
      }
      console.error("[Auth/Spawn-code/check]", e instanceof Error ? e.message : "failed");
      res.status(502).json({ success: false, error: "Spawn isn't answering. Still trying." });
    }
  });

  /**
   * POST /api/auth/puter-sso
   * Auth-page flow: simple Puter identity → scoped Grudge ID (email links existing accounts).
   */
  app.post("/api/auth/telegram", authRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    // The Login Widget posts signed fields instead of an id_token; its own handler is registered further down.
    if (!req.body?.id_token) return next();
    try {
      const proof = await verifyTelegramIdToken(req.body.id_token);
      const tgId = proof.id;
      const display = proof.username || proof.name || `tg${tgId}`;
      const keys = [`telegram:${tgId}`, `puter:telegram:${tgId}`];
      let [user] = await db.select().from(users).where(eq(users.username, keys[0])).limit(1);
      if (!user) {
        [user] = await db.select().from(users).where(eq(users.username, keys[1])).limit(1);
      }
      if (!user) {
        const [link] = await db.select().from(telegramLinks).where(eq(telegramLinks.telegramUserId, tgId)).limit(1);
        if (link?.accountId) {
          const [account] = await db.select().from(accounts).where(eq(accounts.id, link.accountId)).limit(1);
          if (account?.userId) {
            [user] = await db.select().from(users).where(eq(users.id, account.userId)).limit(1);
          }
        }
      }
      if (!user) {
        const grudgeId = generateGrudgeId();
        const password = await hashPassword(crypto.randomBytes(32).toString("hex"));
        const [created] = await db.insert(users).values({
          username: keys[0],
          password,
          grudgeId,
        }).onConflictDoNothing().returning();
        user = created;
        // Two first sign-ins at the same moment: the other one made the account.
        if (!user) [user] = await db.select().from(users).where(eq(users.username, keys[0])).limit(1);
      }
      if (!user) return res.status(500).json({ success: false, error: "Could not open the Grudge account" });
      const account = await ensureAccount(user.id);
      if (account?.walletAddress) {
        await db.insert(telegramLinks).values({
          telegramUserId: tgId,
          accountId: account.id,
          walletAddress: account.walletAddress,
          telegramUsername: proof.username,
        }).onConflictDoUpdate({
          target: telegramLinks.telegramUserId,
          set: {
            accountId: account.id,
            walletAddress: account.walletAddress,
            telegramUsername: proof.username,
          },
        });
      }
      const response = await buildAuthResponse(user, account, { session: freshSession(), name: display });
      setSessionCookie(res, response.token);
      res.json({ ...response, ...(await buildSsoUserPayload(user, account, { isNew: false, puterUsername: display, session: freshSession() })) });
    } catch (e: unknown) {
      proofFailure(res, e, "Auth/Telegram");
    }
  });

  app.post("/api/auth/puter-sso", authRateLimit, async (req: Request, res: Response) => {
    try {
      const proof = await verifyPuterToken(req.body?.puterToken);
      const { user, account, isNew } = await resolvePuterGrudgeAccount(proof);
      const response = await buildAuthResponse(user, account, { session: freshSession(proofFor({ puterUsername: proof.username, email: proof.email })), name: proof.username });
      setSessionCookie(res, response.token);
      res.json({
        ...response,
        ...(await buildSsoUserPayload(user, account, { isNew, puterUsername: proof.username, session: freshSession(proofFor({ puterUsername: proof.username, email: proof.email })) })),
        isNew,
      });
    } catch (e: unknown) {
      proofFailure(res, e, "Auth/Puter-SSO");
    }
  });

  /** POST /api/auth/guest — closed. Product login is Grudge ID only. */
  app.post("/api/auth/guest", authRateLimit, async (_req: Request, res: Response) => {
    res.status(403).json({
      success: false,
      error: "Guest product login is closed. Sign in with Grudge ID.",
      hint: "https://id.grudge-studio.com/login",
    });
  });

  /**
   * POST /api/auth/complete-profile — optional claim username after SSO.
   * Name is NOT required when account.displayName / users.username already set
   * from id.grudge-studio.com / Puter / Discord (fleet account DB SSOT).
   */
  app.post("/api/auth/complete-profile", authRateLimit, async (req: Request, res: Response) => {
    try {
      const token = readSessionToken(req);
      if (!token) return res.status(401).json({ success: false, error: "Not authenticated" });
      if (!JWT_SECRET) return res.status(500).json({ success: false, error: "Authentication not configured" });

      const payload = verifyGrudgeJwt(token, JWT_SECRET) as { userId: string };
      const { username, email, displayName: bodyDisplay } = req.body as {
        username?: string;
        email?: string;
        displayName?: string;
      };

      const session = readSession(req);

      let [user] = await db.select().from(users).where(eq(users.id, payload.userId)).limit(1);
      if (!user) return res.status(404).json({ success: false, error: "User not found" });

      const [account] = await db.select().from(accounts).where(eq(accounts.userId, user.id)).limit(1);

      // Already have account username — allow empty body (skip form)
      const existingName = resolveAccountDisplayName(user, account);
      const requested = (username || bodyDisplay || "").trim();

      if (requested) {
        if (!/^[a-zA-Z0-9_-]{3,30}$/.test(requested)) {
          return res.status(400).json({ success: false, error: "Invalid username" });
        }
        if (isReservedName(requested) && !isStudioAdminRole(roleOfSession({ ...session, grudgeId: user.grudgeId }))) {
          return res.status(409).json({ success: false, error: "Username taken" });
        }
        // Only enforce uniqueness on users.username when claiming a non-provider key
        const [taken] = await db.select().from(users).where(eq(users.username, requested)).limit(1);
        if (taken && taken.id !== user.id) {
          return res.status(409).json({ success: false, error: "Username taken" });
        }
        if (isAutoUsername(user.username) && user.username !== requested) {
          await db.update(users).set({ username: requested }).where(eq(users.id, user.id));
          user = { ...user, username: requested };
        }
        if (account) {
          await storage.updateAccount(account.id, { displayName: requested });
        }
        try {
          const identity = await fetchIdentityUserById(user.id);
          if (identity?.puter_user_id) {
            await stampPuterLink(user.id, {
              id: identity.puter_user_id,
              username: identity.puter_username,
            });
          }
        } catch {
          /* puter_username optional */
        }
      } else if (!existingName || isAutoUsername(existingName)) {
        // No name provided and none on account — still allow skip with synthetic default
        // rather than 400; games never block on missing optional profile name.
        if (account && !account.displayName) {
          const fallback = resolveAccountDisplayName(user, account);
          await storage.updateAccount(account.id, { displayName: fallback });
        }
      }

      if (email) {
        const typed = String(email).trim().toLowerCase();
        if (!/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(typed) || typed.length > 254) {
          return res.status(400).json({ success: false, error: "That doesn't look like an email address" });
        }
        if (isReservedEmail(typed) && !isStudioAdminRole(roleOfSession({ ...session, grudgeId: user.grudgeId }))) {
          return res.status(409).json({ success: false, error: "Sign in with Discord or Puter to use this email" });
        }
        await setTypedEmail(user.id, typed);
      }

      markProfileComplete(user.id);

      const freshAccount = account ? await storage.getAccount(account.id) : await ensureAccount(user.id);
      res.json(
        await buildSsoUserPayload(
          { ...user, email: email?.trim().toLowerCase() || user.email },
          freshAccount ?? null,
          { isNew: false, session },
        ),
      );
    } catch (e: any) {
      console.error("[Auth/CompleteProfile]", e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  /** POST /api/auth/popup-token — mint short-lived launch token for cross-app handoff. */
  app.post("/api/auth/popup-token", authRateLimit, async (req: Request, res: Response) => {
    try {
      const token = readSessionToken(req);
      if (!token) return res.status(401).json({ error: "Authentication required" });
      if (!JWT_SECRET) return res.status(500).json({ error: "Authentication not configured" });

      const payload = verifyGrudgeJwt(token, JWT_SECRET) as { userId: string; grudgeId?: string; rv?: number; sp?: string };
      const audience = (req.body?.audience as string) || "";
      if (!audience || !/^https?:\/\//i.test(audience)) {
        return res.status(400).json({ error: "Valid audience URL required" });
      }
      // Only fleet / signed production origins may receive launch tokens
      let originOnly = "";
      try {
        const validated = validateReturnUrl(audience, {
          base: requestBaseUrl(req),
          dev: STUDIO_ORIGIN_OPTS.dev,
          extraHosts: STUDIO_ORIGIN_OPTS.extraHosts,
          fallback: "",
        });
        if (!validated) {
          return res.status(403).json({ error: "Audience not on fleet allowlist" });
        }
        originOnly = new URL(validated).origin;
        if (!isStudioOrigin(originOnly, STUDIO_ORIGIN_OPTS)) {
          return res.status(403).json({ error: "Audience not on fleet allowlist" });
        }
      } catch {
        return res.status(400).json({ error: "Valid audience URL required" });
      }

      const [user] = await db.select().from(users).where(eq(users.id, payload.userId)).limit(1);
      if (!user) return res.status(404).json({ error: "User not found" });

      const launch = mintLaunchToken(user.id, user.grudgeId || payload.grudgeId || "", originOnly, payload);
      res.json({
        token: launch,
        expiresIn: LAUNCH_TTL,
        maxAgeSec: LAUNCH_MAX_AGE_SEC,
        sessionTtl: JWT_EXPIRES,
      });
    } catch {
      res.status(401).json({ error: "Authentication required" });
    }
  });

  /**
   * POST /api/auth/refresh — re-mint a full session JWT while the current one is still valid.
   * Call from satellites before expiry so the device stays signed in for the full policy window.
   */
  app.post("/api/auth/refresh", authRateLimit, async (req: Request, res: Response) => {
    try {
      const token = readSessionToken(req) || (req.body?.token as string) || "";
      if (!token) return res.status(401).json({ success: false, error: "Authentication required" });
      if (!JWT_SECRET) return res.status(500).json({ success: false, error: "Authentication not configured" });

      const payload = verifyGrudgeJwt(token, JWT_SECRET) as {
        userId?: string;
        grudgeId?: string;
        username?: string;
        type?: string;
        rv?: number;
        sp?: string;
      };
      // Do not refresh launch tokens into sessions here — use session/exchange
      if (payload.type === "launch") {
        return res.status(400).json({
          success: false,
          error: "Launch tokens must use /api/auth/session/exchange or /api/auth/grudge-bridge",
        });
      }
      if (!payload.userId) {
        return res.status(401).json({ success: false, error: "Invalid token" });
      }

      const [user] = await db.select().from(users).where(eq(users.id, payload.userId)).limit(1);
      if (!user) return res.status(404).json({ success: false, error: "User not found" });

      const account = await ensureAccount(user.id);
      const response = await buildAuthResponse(
        { id: user.id, username: user.username, grudgeId: user.grudgeId },
        account,
        { session: payload },
      );
      setSessionCookie(res, response.token);
      res.json({
        ...response,
        expiresIn: JWT_EXPIRES,
        maxAgeSec: SESSION_MAX_AGE_SEC,
        refreshed: true,
      });
    } catch {
      res.status(401).json({ success: false, error: "Invalid or expired token" });
    }
  });

  /**
   * GET|POST /api/auth/session/claim
   * Silent fleet re-entry: if browser already has a valid Grudge session cookie
   * (Domain=.grudge-studio.com from id login), mint a fresh long-lived JWT for
   * the calling satellite without showing the login UI.
   * Call with credentials: 'include' from any *.grudge-studio.com origin.
   */
  const claimSession = async (req: Request, res: Response) => {
    try {
      const token = readSessionToken(req) || (req.body?.token as string) || "";
      if (!token) {
        // Unsigned is normal — 200 so browsers do not log a failed claim probe.
        return res.status(200).json({
          success: false,
          claimed: false,
          error: "No session",
          hint: "Sign in once at id.grudge-studio.com — then claim works on all fleet hosts.",
        });
      }

      if (!JWT_SECRET) {
        return res.status(500).json({ error: "Authentication not configured" });
      }

      const payload = verifyGrudgeJwt(token, JWT_SECRET) as {
        userId?: string;
        grudgeId?: string;
        username?: string;
        type?: string;
        rv?: number;
        sp?: string;
      };
      if (payload.type === "launch") {
        return res.status(400).json({
          success: false,
          error: "Launch tokens must use /api/auth/session/exchange",
        });
      }
      if (!payload.userId) {
        return res.status(401).json({ success: false, error: "Invalid session" });
      }

      const [user] = await db.select().from(users).where(eq(users.id, payload.userId)).limit(1);
      if (!user) return res.status(404).json({ success: false, error: "User not found" });

      const account = await ensureAccount(user.id);
      const response = await buildAuthResponse(
        { id: user.id, username: user.username, grudgeId: user.grudgeId },
        account,
        { session: payload },
      );
      setSessionCookie(res, response.token);
      res.json({
        ...response,
        expiresIn: JWT_EXPIRES,
        maxAgeSec: SESSION_MAX_AGE_SEC,
        claimed: true,
        fleetWide: true,
      });
    } catch {
      res.status(401).json({ success: false, error: "Session expired — sign in again" });
    }
  };
  app.get("/api/auth/session/claim", authRateLimit, claimSession);
  app.post("/api/auth/session/claim", authRateLimit, claimSession);

  /** Resolve id.grudge-studio.com launch JWT → DB user (supports userId, sub, or grudgeId). */
  async function resolveLaunchTokenUser(launchToken: string, audience = "") {
    let grudgeId = "";
    let identityUserId = "";
    let decodedAud = "";
    let session: SessionClaims = null;

    if (!JWT_SECRET) {
      throw new Error("Authentication not configured");
    }

    try {
      const decoded = verifyGrudgeJwt(launchToken, JWT_SECRET) as {
        type?: string;
        userId?: string;
        grudgeId?: string;
        sub?: string | number;
        aud?: string;
        rv?: number;
        sp?: string;
      };
      session = { rv: decoded.rv, sp: decoded.sp };
      decodedAud = decoded.aud || "";
      if (decoded.type === "launch" && decoded.userId) {
        identityUserId = decoded.userId;
        grudgeId = decoded.grudgeId || "";
      } else {
        grudgeId = decoded.grudgeId || "";
        if (decoded.sub != null) identityUserId = String(decoded.sub);
        if (decoded.userId) identityUserId = decoded.userId;
      }
    } catch {
      /* fall through to identity API */
    }

    const aud = audience || decodedAud;
    if (aud && decodedAud && aud !== decodedAud) {
      return { error: "Audience mismatch" as const };
    }

    if (!grudgeId) {
      const identityApi = process.env.IDENTITY_API_URL || "https://grudge-studio.com";
      const ex = await fetch(`${identityApi}/api/auth/session/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: launchToken, audience: aud }),
      });
      if (!ex.ok) return { error: "Invalid or expired token" as const };
      const profile = (await ex.json()) as {
        id?: string | number;
        grudgeId?: string;
        userId?: string;
      };
      grudgeId = profile.grudgeId || "";
      if (profile.userId) identityUserId = profile.userId;
      if (profile.id != null) identityUserId = String(profile.id);
    }

    if (!grudgeId && !identityUserId) {
      return { error: "Token missing grudgeId" as const };
    }

    let user: typeof users.$inferSelect | undefined;
    if (grudgeId) {
      [user] = await db.select().from(users).where(eq(users.grudgeId, grudgeId)).limit(1);
    }
    if (!user && identityUserId) {
      [user] = await db.select().from(users).where(eq(users.id, identityUserId)).limit(1);
    }
    if (!user) return { error: "User not found" as const };
    return { user, session };
  }

  /** POST /api/auth/session/exchange — bridge launch token → session profile + JWT. */
  app.post("/api/auth/session/exchange", authRateLimit, async (req: Request, res: Response) => {
    try {
      const launchToken = req.body?.token as string;
      if (!launchToken) return res.status(400).json({ error: "token required" });

      const audience = (req.body?.audience as string) || "";
      const resolved = await resolveLaunchTokenUser(launchToken, audience);
      if ("error" in resolved) {
        const status =
          resolved.error === "User not found" ? 404 :
          resolved.error === "Audience mismatch" ? 403 : 401;
        return res.status(status).json({ error: resolved.error });
      }

      const { user } = resolved;
      const [account] = await db.select().from(accounts).where(eq(accounts.userId, user.id)).limit(1);
      const displayName =
        account?.displayName ||
        (user.username.includes(":") ? user.username.split(":").slice(1).join(":") : user.username);
      const role = roleOfSession({ ...resolved.session, grudgeId: user.grudgeId });
      const sessionToken = await signToken({
        userId: user.id,
        grudgeId: user.grudgeId || account?.grudgeId || "",
        username: displayName,
        session: resolved.session,
      });
      setSessionCookie(res, sessionToken);

      res.json({
        grudgeId: user.grudgeId || account?.grudgeId || "",
        username: displayName,
        displayName,
        email: user.email || null,
        role,
        isAdmin: isStudioAdminRole(role),
        token: sessionToken,
        sessionToken,
      });
    } catch (e: any) {
      console.error("[Auth/SessionExchange]", e);
      res.status(400).json({ error: "Invalid or expired token" });
    }
  });

  /**
   * POST /api/auth/grudge-bridge
   * Fleet SSO for Puter sites (grudge-crafting.puter.site, etc.):
   * exchange id.grudge-studio.com launch JWT → Railway session for the REAL account.
   * Never mint a synthetic puter:grudge_* user (that yields an empty roster).
   */
  app.post("/api/auth/grudge-bridge", authRateLimit, async (req: Request, res: Response) => {
    try {
      const launchToken = req.body?.token as string;
      if (!launchToken) return res.status(400).json({ success: false, error: "token required" });

      const audience = (req.body?.audience as string) || "";
      const resolved = await resolveLaunchTokenUser(launchToken, audience);
      if ("error" in resolved) {
        const status =
          resolved.error === "User not found" ? 404 :
          resolved.error === "Audience mismatch" ? 403 : 401;
        return res.status(status).json({ success: false, error: resolved.error });
      }

      const { user } = resolved;
      const account = await ensureAccount(user.id);
      const response = await buildAuthResponse(
        { id: user.id, username: user.username, grudgeId: user.grudgeId },
        account,
        { session: resolved.session },
      );
      setSessionCookie(res, response.token);
      res.json({ ...response, success: true });
    } catch (e: any) {
      console.error("[Auth/GrudgeBridge]", e);
      res.status(500).json({ success: false, error: e.message || "Bridge failed" });
    }
  });

  /**
   * POST /api/auth/phantom/nonce
   * SIWS challenge for Solana login or (when already signed in) wallet link.
   */
  app.post("/api/auth/phantom/nonce", authRateLimit, async (req: Request, res: Response) => {
    try {
      const walletAddress = String(req.body?.address || req.body?.walletAddress || "").trim();
      if (!walletAddress) {
        return res.status(400).json({ success: false, error: "address required" });
      }
      const sessionUserId = trySessionUserId(req);
      if (sessionUserId) {
        const account = await ensureAccount(sessionUserId);
        const challenge = createLinkChallenge(account.id, walletAddress, originFromRequest(req));
        return res.json({
          success: true,
          purpose: "link",
          message: challenge.message,
          nonce: challenge.nonce,
          walletAddress: challenge.walletAddress,
          siws: challenge.siws,
        });
      }
      const challenge = createLoginChallenge(walletAddress, originFromRequest(req));
      res.json({
        success: true,
        purpose: "login",
        message: challenge.message,
        nonce: challenge.nonce,
        walletAddress: challenge.walletAddress,
        siws: challenge.siws,
      });
    } catch (e: any) {
      res.status(400).json({ success: false, error: e.message || "Could not start wallet challenge" });
    }
  });

  /**
   * POST /api/auth/phantom/verify
   * Verify SIWS signature. Logged-in session → link wallet to this Grudge ID.
   * Otherwise sign in to the account that already owns the wallet, or create one.
   */
  app.post("/api/auth/phantom/verify", authRateLimit, async (req: Request, res: Response) => {
    try {
      const walletAddress = String(req.body?.address || req.body?.walletAddress || "").trim();
      const message = String(req.body?.message || req.body?.signedMessage || "");
      const signature = String(req.body?.signature || "");
      const provider = normalizeWalletProvider(req.body?.provider);
      if (!walletAddress || !message || !signature) {
        return res.status(400).json({
          success: false,
          error: "address, message, and signature required",
        });
      }

      const sessionUserId = trySessionUserId(req);
      if (sessionUserId) {
        const account = await ensureAccount(sessionUserId);
        const result = await confirmLinkedWallet(
          account.id,
          walletAddress,
          message,
          signature,
          provider,
          provider,
        );
        const [user] = await db.select().from(users).where(eq(users.id, sessionUserId)).limit(1);
        const fresh = await storage.getAccount(account.id);
        const response = await buildAuthResponse(user!, fresh ?? null, { session: readSession(req) });
        setSessionCookie(res, response.token);
        return res.json({
          ...response,
          linked: true,
          walletAddress,
          setPrimary: result.setPrimary,
        });
      }

      consumeSiwsChallenge({
        purpose: "login",
        walletAddress,
        message,
        signature,
      });

      const linkedAccountId = await findAccountIdByWalletAddress(walletAddress);
      let user =
        linkedAccountId
          ? await (async () => {
              const acct = await storage.getAccount(linkedAccountId);
              if (!acct?.userId) return null;
              const [u] = await db.select().from(users).where(eq(users.id, acct.userId)).limit(1);
              return u || null;
            })()
          : null;

      const walletKey = `wallet:${walletAddress}`;
      if (!user) {
        const [byKey] = await db.select().from(users).where(eq(users.username, walletKey)).limit(1);
        user = byKey || null;
      }

      if (!user) {
        const grudgeId = generateGrudgeId();
        const dummyPw = await hashPassword(crypto.randomBytes(32).toString("hex"));
        const [created] = await db
          .insert(users)
          .values({ username: walletKey, password: dummyPw, grudgeId })
          .onConflictDoNothing()
          .returning();
        user =
          created ||
          (await db.select().from(users).where(eq(users.username, walletKey)).limit(1))[0];
      }

      if (!user) {
        return res.status(500).json({ success: false, error: "Failed to resolve wallet account" });
      }

      const account = await ensureAccount(user.id);
      await persistLinkedWallet(account.id, walletAddress, provider, provider);

      const fresh = await storage.getAccount(account.id);
      const response = await buildAuthResponse(user, fresh ?? null, { session: freshSession() });
      setSessionCookie(res, response.token);
      res.json(response);
    } catch (e: any) {
      console.error("[Auth/PhantomVerify]", e);
      res.status(400).json({ success: false, error: e.message || "Wallet verify failed" });
    }
  });

  /**
   * POST /api/auth/wallet
   * Solana wallet login — SIWS required (unsigned address login is closed).
   */
  app.post("/api/auth/wallet", authRateLimit, async (req: Request, res: Response) => {
    const walletAddress = req.body.wallet_address || req.body.walletAddress;
    const message = req.body.message || req.body.signedMessage;
    const signature = req.body.signature;
    if (!walletAddress) {
      return res.status(400).json({ success: false, error: "wallet_address required" });
    }
    if (!message || !signature) {
      return res.status(400).json({
        success: false,
        error:
          "Sign a SIWS message to prove wallet ownership. POST /api/auth/phantom/nonce then /api/auth/phantom/verify.",
      });
    }
    return res.status(400).json({
      success: false,
      error: "Use /api/auth/phantom/verify after /api/auth/phantom/nonce.",
      hint: "https://id.grudge-studio.com/account",
    });
  });

  /**
   * POST /api/auth/wallet
   * Solana wallet login — SIWS required (unsigned address login is closed).
   */
  app.post("/api/auth/wallet", authRateLimit, async (req: Request, res: Response) => {
    const walletAddress = req.body.wallet_address || req.body.walletAddress;
    const message = req.body.message || req.body.signedMessage;
    const signature = req.body.signature;
    if (!walletAddress) {
      return res.status(400).json({ success: false, error: "wallet_address required" });
    }
    if (!message || !signature) {
      return res.status(400).json({
        success: false,
        error:
          "Sign a SIWS message to prove wallet ownership. POST /api/auth/phantom/nonce then /api/auth/phantom/verify.",
      });
    }
    req.body.address = walletAddress;
    req.body.message = message;
    req.body.signature = signature;
    // Delegate to SIWS verify (same handler stack via internal re-call is messy —
    // clients should hit /phantom/verify. Keep a clear error if they didn't.)
    return res.status(400).json({
      success: false,
      error: "Use /api/auth/phantom/verify after /api/auth/phantom/nonce.",
      hint: "https://id.grudge-studio.com/account",
    });
  });

  /**
   * POST /api/auth/login
   * Username + password login.
   */
  app.post("/api/auth/login", authRateLimit, async (req: Request, res: Response) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) {
        return res.status(400).json({ success: false, error: "Username and password required" });
      }

      const user = await findUserForPasswordLogin(username);
      if (!user) {
        return res.status(401).json({ success: false, error: "Invalid username or password" });
      }

      if (overLimit(`login:${user.id}`, RATE_MAX_TARGET)) {
        return res.status(429).json({
          success: false,
          error: "Too many wrong passwords for this account. Try again later, or sign in another way.",
        });
      }
      const valid = await verifyPassword(password, user.password);
      if (!valid) {
        rateLimit(`login:${user.id}`, RATE_MAX_TARGET);
        return res.status(401).json({ success: false, error: "Invalid username or password" });
      }

      await markHasPassword(user.id);
      const account = await ensureAccount(user.id);
      const response = await buildAuthResponse(user, account, { session: freshSession() });
      setSessionCookie(res, response.token);
      res.json(response);
    } catch (e: any) {
      console.error("[Auth/Login]", e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  /**
   * POST /api/auth/register
   * Create new account with username + password.
   * Generates unique referral code and creates Crossmint wallet on register.
   */
  app.post("/api/auth/register", authRateLimit, async (req: Request, res: Response) => {
    try {
      const { username, password, email, referralCode: claimedCode } = req.body;
      if (!username || !password) {
        return res.status(400).json({ success: false, error: "Username and password required" });
      }
      if (!/^[a-zA-Z0-9_-]{3,30}$/.test(String(username).trim())) {
        return res.status(400).json({ success: false, error: "Username must be 3–30 letters, numbers, _ or -" });
      }
      if (typeof password !== "string" || password.length < 8) {
        return res.status(400).json({ success: false, error: "Password must be at least 8 characters" });
      }
      if (isReservedName(username)) {
        return res.status(409).json({ success: false, error: "Username already taken" });
      }
      if (isReservedEmail(email)) {
        return res.status(409).json({ success: false, error: "Sign in with Discord or Puter to use this email" });
      }

      // Check if username taken
      const [existing] = await db
        .select()
        .from(users)
        .where(sql`lower(${users.username}) = ${username.trim().toLowerCase()}`)
        .limit(1);

      if (existing) {
        return res.status(409).json({ success: false, error: "Username already taken" });
      }

      // Validate claimed referral code if provided (case-insensitive)
      let referrerAccount: typeof accounts.$inferSelect | undefined;
      if (claimedCode && typeof claimedCode === 'string') {
        const normalized = claimedCode.toUpperCase().trim();
        [referrerAccount] = await db
          .select()
          .from(accounts)
          .where(sql`UPPER(${accounts.referralCode}) = ${normalized}`)
          .limit(1);
        if (!referrerAccount) {
          return res.status(400).json({ success: false, error: "Invalid referral code" });
        }
      }

      const grudgeId = generateGrudgeId();
      const hashedPw = await hashPassword(password);

      const [user] = await db
        .insert(users)
        .values({
          username: username.trim(),
          password: hashedPw,
          grudgeId,
          email: email ? String(email).trim().toLowerCase() : null,
        })
        .returning();

      const account = await ensureAccount(user.id);
      
      // Generate unique referral code for new account
      const myReferralCode = await generateUniqueReferralCode();
      
      // Update account with referral code and claimed referral
      const accountUpdates: any = {
        displayName: username.trim(),
        referralCode: myReferralCode,
      };
      
      // Always grant first character on register (one per new account)
      accountUpdates.firstCharacterGranted = true;
      accountUpdates.characterTokens = (account.characterTokens || 1) + 1;
      
      // Track referral code if provided (independent of character grant)
      if (referrerAccount) {
        accountUpdates.referredBy = referrerAccount.referralCode;
      }
      
      await storage.updateAccount(account.id, accountUpdates);
      await markHasPassword(user.id);
      markProfileComplete(user.id);
      
      const fresh = await storage.getAccount(account.id);
      const response = await buildAuthResponse(user, fresh || account, { session: freshSession() });
      setSessionCookie(res, response.token);
      res.json({
        ...response,
        message: referrerAccount
          ? "Welcome to Grudge Warlords! Your referral bonus has been applied."
          : "Welcome to Grudge Warlords!",
        referralCode: myReferralCode,
        firstCharacterGranted: true,
      });
    } catch (e: any) {
      console.error("[Auth/Register]", e);
      if (e.code === "23505") {
        return res.status(409).json({ success: false, error: "Username already taken" });
      }
      res.status(500).json({ success: false, error: e.message });
    }
  });

  /**
   * GET /api/auth/verify
   * Verify JWT token — returns user info if valid.
   */
  app.get("/api/auth/verify", async (req: Request, res: Response) => {
    try {
      const authHeader = req.get("Authorization") || "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;

      if (!token) {
        return res.json({ success: false, valid: false });
      }

      if (!JWT_SECRET) {
        return res.status(500).json({ success: false, valid: false, error: "Authentication not configured" });
      }

      const payload = verifyGrudgeJwt(token, JWT_SECRET) as any;
      res.json({
        success: true,
        valid: true,
        userId: payload.userId,
        grudgeId: payload.grudgeId,
        username: payload.username,
      });
    } catch {
      res.json({ success: false, valid: false });
    }
  });

  /**
   * POST /api/auth/puter-link
   * Link a Puter UUID to an existing authenticated account (background call).
   */
  app.post("/api/auth/puter-link", async (req: Request, res: Response) => {
    try {
      const token = readSessionToken(req) || "";
      if (!token) return res.status(401).json({ success: false, error: "Auth required" });
      if (!JWT_SECRET) return res.status(500).json({ success: false, error: "Authentication not configured" });

      const payload = verifyGrudgeJwt(token, JWT_SECRET) as { userId?: string; grudgeId?: string };
      if (!payload.userId) return res.status(401).json({ success: false, error: "Invalid token" });

      const proof = await verifyPuterToken(req.body?.puterToken);
      const puterUuid = proof.id;

      const already = await findUserByPuterId(puterUuid);
      if (already && already.id !== payload.userId) {
        return res.status(409).json({
          success: false,
          error: "This Puter account is already linked to another Grudge ID",
          linkedGrudgeId: already.grudgeId || null,
        });
      }

      // Stamp Puter onto the *authenticated* user — never create a second grudge_id.
      await stampPuterLink(payload.userId, {
        id: proof.id,
        username: proof.username,
        email: proof.email,
      });
      const account = await ensureAccount(payload.userId);
      const identity = await fetchIdentityUserById(payload.userId);
      res.json({
        success: true,
        linked: true,
        grudgeId: identity?.grudgeId || payload.grudgeId || account.grudgeId || null,
        puter_user_id: puterUuid,
        walletAddress: account.walletAddress || null,
        walletType: (account as { walletType?: string | null }).walletType || null,
        providers: identity ? listLinkedProviders(identity) : ["puter"],
      });
    } catch (e: any) {
      if (e instanceof ProofError) return proofFailure(res, e, "Auth/Puter-Link");
      res.status(400).json({ success: false, error: e?.message || "Invalid token" });
    }
  });

  /**
   * GET /api/auth/discord/start (+ /auth/discord/start alias)
   * Discord OAuth on id.grudge-studio.com — identify + email only.
   * Accepts return|returnUrl|redirect|redirect_uri (auth-page uses redirect).
   * Omits prompt=consent so returning users get one-tap approve (easiest re-entry).
   */
  const discordStart = (req: Request, res: Response) => {
    const rawReturn =
      (req.query.return as string) ||
      (req.query.returnUrl as string) ||
      (req.query.redirect as string) ||
      (req.query.redirect_uri as string) ||
      "https://grudgewarlords.com/auth/callback";
    const returnUrl = validateReturnUrl(rawReturn, {
      base: requestBaseUrl(req),
      dev: STUDIO_ORIGIN_OPTS.dev,
      extraHosts: STUDIO_ORIGIN_OPTS.extraHosts,
      fallback: "https://grudgewarlords.com/auth/callback",
    });
    const clientId = process.env.DISCORD_CLIENT_ID;
    if (!clientId) {
      return res.status(503).json({ success: false, error: "Discord OAuth not configured" });
    }
    const redirectUri = discordRedirectUri();
    // Connecting Discord to an account that is already signed in: the state is signed, so only this person's own
    // request can come back as theirs. It is not a session and holds no `userId`.
    const linkTo = req.query.link === "1" ? trySessionUserId(req) : null;
    if (req.query.link === "1" && !linkTo) return res.redirect("/login");
    if (linkTo && !isConfirmedSession(readSession(req))) return res.redirect("/account?discord=signin");
    const state = linkTo ? jwt.sign({ type: "discord-link", linkTo }, JWT_SECRET, { expiresIn: "10m" }) : returnUrl;
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      // Minimal scopes — easiest approval
      scope: "identify email",
      state,
    });
    // Do NOT set prompt=consent (forces re-auth every time). Discord only prompts when needed.
    res.redirect(`https://discord.com/api/oauth2/authorize?${params.toString()}`);
  };
  app.get("/api/auth/discord/start", discordStart);
  app.get("/auth/discord/start", discordStart);

  /**
   * GET /api/auth/scoped-profile
   * Safe account snapshot for Discord cards / bots — masked IDs, no secrets.
   */
  app.get("/api/auth/scoped-profile", async (req: Request, res: Response) => {
    try {
      const authHeader = req.get("Authorization") || "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      if (!token) return res.status(401).json({ success: false, error: "No token" });
      if (!JWT_SECRET) return res.status(500).json({ success: false, error: "Authentication not configured" });

      const payload = verifyGrudgeJwt(token, JWT_SECRET) as { userId?: string };
      if (!payload.userId) return res.status(401).json({ success: false, error: "Invalid token" });

      const profile = await buildScopedProfile(payload.userId, { mask: true });
      if (!profile) return res.status(404).json({ success: false, error: "User not found" });

      res.json({ success: true, profile });
    } catch {
      res.status(401).json({ success: false, error: "Invalid or expired token" });
    }
  });

  /**
   * GET /api/auth/discord/callback (+ /auth/discord/callback alias)
   * Exchanges code → Discord user → long-lived Grudge session + dual handoff.
   * redirect_uri MUST match discordStart (discordRedirectUri()).
   */
  const discordCallback = async (req: Request, res: Response) => {
    const { code, state, error: oauthError } = req.query as {
      code?: string;
      state?: string;
      error?: string;
    };
    const linkTo = readDiscordLinkState(state);
    if (linkTo) {
      const back = (result: string) => res.redirect(`/account?discord=${result}`);
      if (oauthError || !code) return back("cancelled");
      // The same person has to be signed in here when Discord sends them back.
      if (trySessionUserId(req) !== linkTo) return back("signin");
      try {
        const who = await fetchDiscordUser(code);
        if (!who) return back("failed");
        const email = who.verified === true ? who.email : null;
        const owner = (await findUserByDiscordId(who.id)) || (email ? await findUserByEmail(email) : null);
        if (owner && owner.id !== linkTo) return back("taken");
        await stampDiscordLink(linkTo, { id: who.id, username: who.global_name || who.username || null, email });
        return back("connected");
      } catch (e: unknown) {
        console.error("[Auth/Discord-link]", e instanceof Error ? e.message : "failed");
        return back("failed");
      }
    }
    const rawReturn = state || "https://grudgewarlords.com/";
    const returnUrl = validateReturnUrl(rawReturn, {
      base: requestBaseUrl(req),
      dev: STUDIO_ORIGIN_OPTS.dev,
      extraHosts: STUDIO_ORIGIN_OPTS.extraHosts,
      fallback: "https://grudgewarlords.com/",
    });

    if (oauthError || !code) {
      return res.redirect(
        `${returnUrl}${returnUrl.includes("?") ? "&" : "?"}error=${encodeURIComponent(oauthError || "Discord auth cancelled")}`,
      );
    }

    try {
      const clientId = process.env.DISCORD_CLIENT_ID;
      const clientSecret = process.env.DISCORD_CLIENT_SECRET;

      if (!clientId || !clientSecret) {
        return res.redirect(`${returnUrl}?error=Discord+not+configured`);
      }

      const redirectUri = discordRedirectUri();
      const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
        }),
      });

      const tokenData = (await tokenRes.json()) as { access_token?: string; error?: string };
      if (!tokenData.access_token) {
        console.error("[Auth/Discord] token exchange failed", tokenData);
        return res.redirect(`${returnUrl}?error=Discord+token+exchange+failed`);
      }

      const userRes = await fetch("https://discord.com/api/users/@me", {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      const discordUser = (await userRes.json()) as {
        id?: string;
        username?: string;
        global_name?: string;
        email?: string;
        verified?: boolean;
      };
      const discordEmail = discordUser.verified === true ? discordUser.email : undefined;

      if (!discordUser.id) {
        return res.redirect(`${returnUrl}?error=Discord+user+fetch+failed`);
      }

      // Single-account SSOT: merge by discord_id OR email (never a second grudge_id for same human)
      const { user: identity, isNew, mergedByEmail } = await resolveDiscordGrudgeAccount({
        id: discordUser.id,
        username: discordUser.username,
        global_name: discordUser.global_name,
        email: discordEmail,
      });
      const session = freshSession(proofFor({ email: discordEmail }));
      const user = asSchemaUser(identity);
      if (mergedByEmail) {
        console.log(
          `[Auth/Discord] email-merge → grudge_id=${identity.grudgeId} user=${user.username} discord=${discordUser.id}`,
        );
      } else if (isNew) {
        console.log(`[Auth/Discord] created grudge_id=${identity.grudgeId} discord=${discordUser.id}`);
      }

      const account = await ensureAccount(user.id);
      const displayName =
        discordUser.global_name ||
        discordUser.username ||
        account?.displayName ||
        identity.display_name ||
        "Discord Player";
      if (account && (!account.displayName || account.displayName.startsWith("discord:"))) {
        await storage.updateAccount(account.id, { displayName });
      }
      // Align accounts.grudge_id when it was a display-name placeholder
      if (
        user.grudgeId &&
        account?.grudgeId &&
        account.grudgeId !== user.grudgeId &&
        (!String(account.grudgeId).startsWith("GRUDGE_") ||
          account.grudgeId === "GRUDACHAIN")
      ) {
        try {
          await storage.updateAccount(account.id, { grudgeId: user.grudgeId } as any);
        } catch {
          /* non-fatal */
        }
      }

      const grudgeId = user.grudgeId || account?.grudgeId || "";
      const ssoToken = await signToken({
        userId: user.id,
        grudgeId,
        username: displayName,
        session,
      });
      setSessionCookie(res, ssoToken);

      let launchToken = "";
      try {
        const aud = new URL(returnUrl).origin;
        launchToken = mintLaunchToken(user.id, grudgeId, aud, session);
      } catch {
        /* ignore */
      }

      res.redirect(302, appendSsoParams(returnUrl, ssoToken, grudgeId, displayName, launchToken));
    } catch (e: any) {
      console.error("[Auth/Discord]", e);
      res.redirect(`${returnUrl}?error=Discord+auth+error`);
    }
  };
  app.get("/api/auth/discord/callback", discordCallback);
  app.get("/auth/discord/callback", discordCallback);

  /**
   * Telegram Login Widget (@grudagamebot)
   * BotFather domain: id.grudge-studio.com  (/empty to clear)
   * Widget docs: https://core.telegram.org/widgets/login
   */
  const telegramLogin = async (req: Request, res: Response) => {
    const rawReturn =
      String(
        (req.method === "POST" ? (req.body as any)?.returnTo : undefined) ||
          req.query.returnTo ||
          req.query.state ||
          "https://grudgewarlords.com/",
      ) || "https://grudgewarlords.com/";
    const returnUrl = isFleetAllowedReturnUrl(rawReturn)
      ? rawReturn
      : "https://grudgewarlords.com/";

    const data =
      req.method === "POST"
        ? { ...(req.body || {}) }
        : { ...(req.query as Record<string, unknown>) };
    delete data.returnTo;
    delete data.state;

    const verified = verifyTelegramLoginWidget(data);
    if (!verified.ok) {
      if (req.method === "POST") {
        return res.status(401).json({ success: false, error: verified.error });
      }
      return res.redirect(
        `${returnUrl}${returnUrl.includes("?") ? "&" : "?"}error=${encodeURIComponent(verified.error)}`,
      );
    }

    try {
      const tg = verified.payload;
      const { user: identity, isNew } = await resolveTelegramGrudgeAccount({
        id: String(tg.id),
        username: tg.username || null,
        first_name: tg.first_name || null,
        last_name: tg.last_name || null,
      });
      const user = asSchemaUser(identity);
      const account = await ensureAccount(user.id);
      const displayName =
        [tg.first_name, tg.last_name].filter(Boolean).join(" ").trim() ||
        tg.username ||
        account?.displayName ||
        identity.display_name ||
        "Telegram Player";

      if (account) {
        await stampTelegramLink(account.id, account.walletAddress, {
          id: String(tg.id),
          username: tg.username || null,
        });
        if (!account.displayName || String(account.displayName).startsWith("telegram:")) {
          await storage.updateAccount(account.id, { displayName });
        }
      }

      const grudgeId = user.grudgeId || account?.grudgeId || "";
      const ssoToken = await signToken({
        userId: user.id,
        grudgeId,
        username: displayName,
        session: freshSession(),
      });
      setSessionCookie(res, ssoToken);

      console.log(
        `[Auth/Telegram] ${isNew ? "created" : "login"} @${telegramBotUsername()} tg=${tg.id} grudge_id=${grudgeId}`,
      );

      if (req.method === "POST") {
        let launchToken = "";
        try {
          const aud = new URL(returnUrl).origin;
          launchToken = mintLaunchToken(user.id, grudgeId, aud, freshSession());
        } catch {
          /* ignore */
        }
        return res.json({
          success: true,
          token: ssoToken,
          access_token: ssoToken,
          grudgeId,
          username: displayName,
          isNew,
          returnTo: appendSsoParams(returnUrl, ssoToken, grudgeId, displayName, launchToken),
        });
      }

      let launchToken = "";
      try {
        const aud = new URL(returnUrl).origin;
        launchToken = mintLaunchToken(user.id, grudgeId, aud, freshSession());
      } catch {
        /* ignore */
      }
      return res.redirect(
        302,
        appendSsoParams(returnUrl, ssoToken, grudgeId, displayName, launchToken),
      );
    } catch (e: any) {
      console.error("[Auth/Telegram]", e);
      if (req.method === "POST") {
        return res.status(500).json({ success: false, error: e?.message || "Telegram auth error" });
      }
      return res.redirect(`${returnUrl}?error=Telegram+auth+error`);
    }
  };
  app.get("/api/auth/telegram/callback", telegramLogin);
  app.get("/auth/telegram/callback", telegramLogin);
  app.post("/api/auth/telegram", telegramLogin);
  app.post("/api/auth/telegram/callback", telegramLogin);
  app.get("/api/auth/telegram/widget-config", (_req: Request, res: Response) => {
    res.json({
      success: true,
      botUsername: telegramBotUsername(),
      domain: "id.grudge-studio.com",
      authUrl: "https://id.grudge-studio.com/api/auth/telegram/callback",
      docs: "https://core.telegram.org/widgets/login",
      botFather: "Link website domain id.grudge-studio.com — use /empty to remove",
    });
  });

  // ── GET /api/auth/me — Full user profile from JWT ─────────────────

  app.get("/api/auth/me", async (req: Request, res: Response) => {
    try {
      const token = readSessionToken(req);
      if (!token) {
        return res.status(401).json({ success: false, error: "No token provided" });
      }

      if (!JWT_SECRET) {
        return res.status(500).json({ success: false, error: "Authentication not configured" });
      }

      const payload = verifyGrudgeJwt(token, JWT_SECRET) as any;
      const userId = payload.userId;

      let [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!user) {
        return res.status(404).json({ success: false, error: "User not found" });
      }

      let [account] = await db.select().from(accounts).where(eq(accounts.userId, userId)).limit(1);

      const identity = await fetchIdentityUserById(user.id).catch(() => null);
      const spawnLink = await readSpawnLink(user.id);
      const providers = detectProviders(user.username, identity);
      if (spawnLink?.spawnUserId && !providers.includes("spawn")) providers.push("spawn");
      const displayName = resolveAccountDisplayName(user, account, [payload.username]);
      const needsProfile =
        !hasClaimedUsername(user, account, [payload.username]) &&
        isAutoUsername(user.username) &&
        !rateLimitMap.has(`${PROFILE_COMPLETE_KEY}${user.id}`);

      // Prefer email from DB; fall back to JWT claims (Puter SSO may mint with email)
      const email = user.email || payload.email || null;
      const role = roleOfSession({ ...readSession(req), grudgeId: user.grudgeId });

      const usernameClaimed = hasClaimedUsername(user, account, [payload.username]) && !isAutoUsername(user.username);

      if (account?.grudgeId && !user.grudgeId) {
        await db.update(users).set({ grudgeId: account.grudgeId }).where(eq(users.id, user.id));
        user = { ...user, grudgeId: account.grudgeId };
      }

      let linkedAddrs: string[] = [];
      try {
        if (account) {
          const linked = await listLinkedWallets(account.id);
          linkedAddrs = linked.map((w) => w.walletAddress).filter(Boolean);
        }
      } catch {
        /* table may not exist on older shards */
      }
      const walletType = account?.walletType || null;
      const custodialWallet =
        walletType === "crossmint" ? account?.walletAddress || null : null;
      const linkedSolana =
        linkedAddrs[0] ||
        (walletType === "external" ? account?.walletAddress || null : null);

      res.json({
        success: true,
        id: user.id,
        grudgeId: user.grudgeId || account?.grudgeId || "",
        username: displayName,
        displayName,
        handle: usernameClaimed ? user.username : null,
        loginUsername: user.username,
        usernameClaimed,
        email,
        walletType,
        walletAddress: account?.walletAddress || null,
        custodialWallet,
        linkedSolana,
        linkedWallets: linkedAddrs,
        solanaAddress: linkedSolana || account?.walletAddress || null,
        gbuxBalance: account?.gbuxBalance || 0,
        accountXp: account?.accountXp || 0,
        isPremium: (account?.premiumCurrency || 0) > 0,
        avatarUrl: account?.avatarUrl || null,
        providers,
        needsProfile,
        role,
        isAdmin: isStudioAdminRole(role),
        spawnUserId:
          spawnLink?.spawnUserId ||
          (user.username.startsWith("spawn:") ? user.username.slice("spawn:".length) : null),
        spawnUsername: spawnLink?.spawnUsername || null,
      });
    } catch {
      res.status(401).json({ success: false, error: "Invalid or expired token" });
    }
  });

  // ── GET /api/auth/google/start — Google OAuth ─────────────────────
  // Google sign-in routes through the Puter SDK on the client side.
  // This endpoint exists so the client doesn't 404 — it returns
  // instructions to use the Puter SDK popup instead.

  app.get("/api/auth/google/start", (_req: Request, res: Response) => {
    res.json({
      success: false,
      error: "Google OAuth is handled via Puter SDK on the client. Call loginWithPuterSDK() instead.",
      method: "puter_sdk",
    });
  });

  // ── POST /api/auth/phone/send — Send SMS verification code ────────
  // Requires TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER

  app.post("/api/auth/phone/send", async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!rateLimit(`phone:${ip}`, RATE_MAX_PHONE)) {
      return res.status(429).json({ success: false, error: "Too many SMS requests. Try again later." });
    }

    try {
      const { phone } = req.body;
      if (!phone || typeof phone !== "string" || phone.length < 10) {
        return res.status(400).json({ success: false, error: "Valid phone number required" });
      }

      if (!rateLimit(`phone-to:${phone}`, RATE_MAX_PHONE)) {
        return res.status(429).json({ success: false, error: "Too many SMS requests. Try again later." });
      }

      const accountSid = process.env.TWILIO_ACCOUNT_SID;
      const authToken = process.env.TWILIO_AUTH_TOKEN;
      const fromNumber = process.env.TWILIO_PHONE_NUMBER;

      if (!accountSid || !authToken || !fromNumber) {
        return res.status(501).json({ success: false, error: "SMS not configured. Use another sign-in method." });
      }

      // Generate 6-digit code, store in memory with 10-min TTL
      const code = crypto.randomInt(100000, 999999).toString();
      const codeKey = `phone_code:${phone}`;
      rateLimitMap.delete(`${codeKey}:tries`);
      rateLimitMap.set(codeKey, { count: parseInt(code), resetAt: Date.now() + 10 * 60 * 1000 });

      // Send via Twilio REST API (no SDK dependency)
      const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
      const twilioAuth = Buffer.from(`${accountSid}:${authToken}`).toString("base64");

      const smsRes = await fetch(twilioUrl, {
        method: "POST",
        headers: {
          Authorization: `Basic ${twilioAuth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          To: phone,
          From: fromNumber,
          Body: `Your Grudge Warlords code is: ${code}. Valid for 10 minutes.`,
        }),
      });

      if (!smsRes.ok) {
        const err = await smsRes.text();
        console.error("[Auth/Phone] Twilio error:", err);
        return res.status(502).json({ success: false, error: "Failed to send SMS" });
      }

      res.json({ success: true, message: "Verification code sent" });
    } catch (e: any) {
      console.error("[Auth/Phone/Send]", e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // ── POST /api/auth/phone/verify — Verify SMS code → login ─────────

  app.post("/api/auth/phone/verify", authRateLimit, async (req: Request, res: Response) => {
    try {
      const { phone, code } = req.body;
      if (!phone || !code) {
        return res.status(400).json({ success: false, error: "Phone and code required" });
      }

      // Check stored code
      const codeKey = `phone_code:${phone}`;
      const stored = rateLimitMap.get(codeKey);
      if (!stored || Date.now() > stored.resetAt) {
        return res.status(401).json({ success: false, error: "Code expired. Request a new one." });
      }
      if (stored.count.toString() !== code.toString()) {
        // A code allows a few tries, then a new one has to be asked for. Nobody else's sign-in is blocked by this.
        if (!rateLimit(`${codeKey}:tries`, CODE_MAX_TRIES)) rateLimitMap.delete(codeKey);
        return res.status(401).json({ success: false, error: "Invalid code" });
      }

      // Code valid — consume it
      rateLimitMap.delete(codeKey);
      rateLimitMap.delete(`${codeKey}:tries`);

      // Find or create user by phone
      const phoneKey = `phone:${phone}`;
      let [user] = await db.select().from(users).where(eq(users.username, phoneKey)).limit(1);

      if (!user) {
        const grudgeId = generateGrudgeId();
        const dummyPw = await hashPassword(crypto.randomBytes(32).toString("hex"));
        [user] = await db
          .insert(users)
          .values({ username: phoneKey, password: dummyPw, grudgeId })
          .onConflictDoNothing()
          .returning();

        if (!user) {
          [user] = await db.select().from(users).where(eq(users.username, phoneKey)).limit(1);
        }
      }

      if (!user) {
        return res.status(500).json({ success: false, error: "Failed to create phone account" });
      }

      const account = await ensureAccount(user.id);
      const shortPhone = `${phone.slice(0, 3)}***${phone.slice(-4)}`;
      const response = await buildAuthResponse({ ...user, username: shortPhone }, account, { session: freshSession() });
      setSessionCookie(res, response.token);
      res.json(response);
    } catch (e: any) {
      console.error("[Auth/Phone/Verify]", e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  /**
   * POST /api/auth/referral/claim
   * Claim a referral code for an existing authenticated account.
   * Grants first free character if this is the first successful claim.
   */
  app.post("/api/auth/referral/claim", authRateLimit, async (req: Request, res: Response) => {
    try {
      const token = readSessionToken(req);
      if (!token) {
        return res.status(401).json({ success: false, error: "Authentication required" });
      }

      if (!JWT_SECRET) {
        return res.status(500).json({ success: false, error: "Authentication not configured" });
      }

      const payload = verifyGrudgeJwt(token, JWT_SECRET) as { userId: string };
      const { code } = req.body as { code?: string };
      
      if (!code || typeof code !== 'string') {
        return res.status(400).json({ success: false, error: "Referral code required" });
      }

      const [user] = await db.select().from(users).where(eq(users.id, payload.userId)).limit(1);
      if (!user) {
        return res.status(404).json({ success: false, error: "User not found" });
      }

      const [account] = await db.select().from(accounts).where(eq(accounts.userId, user.id)).limit(1);
      if (!account) {
        return res.status(404).json({ success: false, error: "Account not found" });
      }

      // Check if already claimed a referral code
      if (account.referredBy) {
        return res.status(400).json({ 
          success: false, 
          error: "You have already claimed a referral code",
          claimedCode: account.referredBy,
        });
      }

      // Validate referral code (case-insensitive)
      const normalized = code.toUpperCase().trim();
      const [referrerAccount] = await db
        .select()
        .from(accounts)
        .where(sql`UPPER(${accounts.referralCode}) = ${normalized}`)
        .limit(1);

      if (!referrerAccount) {
        return res.status(400).json({ success: false, error: "Invalid referral code" });
      }

      // Can't claim your own referral code
      if (referrerAccount.id === account.id) {
        return res.status(400).json({ success: false, error: "Cannot claim your own referral code" });
      }

      // Update account with claimed referral and grant first character if not already granted
      const updates: any = {
        referredBy: referrerAccount.referralCode,
      };
      
      if (!account.firstCharacterGranted) {
        updates.firstCharacterGranted = true;
        updates.characterTokens = (account.characterTokens || 1) + 1;
      }

      await storage.updateAccount(account.id, updates);

      const fresh = await storage.getAccount(account.id);
      res.json({
        success: true,
        claimedCode: referrerAccount.referralCode,
        firstCharacterGranted: !account.firstCharacterGranted,
        characterTokens: fresh?.characterTokens || account.characterTokens,
      });
    } catch (e: any) {
      console.error("[Auth/ReferralClaim]", e);
      if (e.name === 'JsonWebTokenError') {
        return res.status(401).json({ success: false, error: "Invalid token" });
      }
      res.status(500).json({ success: false, error: e.message || "Failed to claim referral code" });
    }
  });

  /**
   * GET /api/auth/referral/me
   * Get the authenticated user's referral information.
   */
  app.get("/api/auth/referral/me", async (req: Request, res: Response) => {
    try {
      const token = readSessionToken(req);
      if (!token) {
        return res.status(401).json({ success: false, error: "Authentication required" });
      }

      if (!JWT_SECRET) {
        return res.status(500).json({ success: false, error: "Authentication not configured" });
      }

      const payload = verifyGrudgeJwt(token, JWT_SECRET) as { userId: string };
      const [user] = await db.select().from(users).where(eq(users.id, payload.userId)).limit(1);
      
      if (!user) {
        return res.status(404).json({ success: false, error: "User not found" });
      }

      const [account] = await db.select().from(accounts).where(eq(accounts.userId, user.id)).limit(1);
      if (!account) {
        return res.status(404).json({ success: false, error: "Account not found" });
      }

      res.json({
        success: true,
        referralCode: account.referralCode || null,
        referredBy: account.referredBy || null,
        firstCharacterGranted: account.firstCharacterGranted || false,
        characterTokens: account.characterTokens || 1,
      });
    } catch (e: any) {
      console.error("[Auth/ReferralMe]", e);
      if (e.name === 'JsonWebTokenError') {
        return res.status(401).json({ success: false, error: "Invalid token" });
      }
      res.status(500).json({ success: false, error: e.message || "Failed to get referral info" });
    }
  });

  registerAuthMethods(app, {
    limit: authRateLimit,
    session: (req) => {
      const userId = trySessionUserId(req);
      return userId ? { userId, claims: readSession(req) } : null;
    },
    signIn: async (res, userId, { name, proof, isNew = false }) => {
      const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!user) throw new ProofError("That account is gone.");
      const account = await ensureAccount(user.id);
      const session = freshSession(proof ?? null);
      const response = await buildAuthResponse(user, account, { session, name });
      setSessionCookie(res, response.token);
      res.json({ ...response, ...(await buildSsoUserPayload(user, account, { isNew, puterUsername: name, session })), isNew });
    },
    endSession: clearSessionCookie,
  });

  console.log(
    `[Auth] Routes registered (session=${JWT_EXPIRES}, launch=${LAUNCH_TTL}): /api/auth/{page,puter,puter-sso,guest,complete-profile,popup-token,refresh,session/exchange,grudge-bridge,wallet,phantom/nonce,phantom/verify,login,register,verify,me,puter-link,discord/callback,google/start,phone/send,phone/verify}`,
    `[Auth] Routes registered (session=${JWT_EXPIRES}, launch=${LAUNCH_TTL}): /api/auth/{page,puter,puter-sso,guest,complete-profile,popup-token,refresh,session/exchange,grudge-bridge,wallet,phantom/nonce,phantom/verify,login,register,verify,me,puter-link,discord/callback,google/start,phone/send,phone/verify,referral/claim,referral/me}`,
  );
}
