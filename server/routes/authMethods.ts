/**
 * Ways to sign in to Grudge ID that sit next to the ones in auth.ts, and connecting them to one account.
 *
 *   GET    /api/auth/providers            which ways are switched on here, so the page shows only those that work
 *   POST   /api/auth/logout               ends the session on this device
 *   POST   /api/auth/google               Google's own sign-in button (GOOGLE_CLIENT_ID, a public value)
 *   POST   /api/auth/phone/send           texts a code (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_VERIFY_SERVICE_SID)
 *   POST   /api/auth/phone/verify         signs in with it, or connects the number to the signed-in account (link: true)
 *   POST   /api/auth/passkey/options      start adding a passkey (signed in) or signing in with one
 *   POST   /api/auth/passkey/add          finish adding one
 *   POST   /api/auth/passkey/login        finish signing in
 *   DELETE /api/auth/passkey/:id          remove one
 *   POST   /api/auth/telegram-link        connect Telegram to the signed-in account
 */
import crypto from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import { OAuth2Client } from "google-auth-library";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { pool } from "../db";
import { ProofError, verifyTelegramIdToken } from "../lib/providerProof";
import { checkPhoneCode, normalizePhone, phoneReady, sendPhoneCode } from "../lib/phoneCode";
import { isConfirmedSession, proofFor, type SessionClaims } from "../lib/verifiedRole";
import { LinkConflict, linkTelegramToUser, resolveGoogleIdentity, resolvePhoneIdentity, stampGoogleLink, stampPhoneLink } from "../lib/identityLink";

type Helpers = {
  limit: (req: Request, res: Response, next: NextFunction) => void;
  /** Counts one more for `key` and says whether it is still under `max` for this quarter of an hour. */
  allow: (key: string, max: number) => boolean;
  ip: (req: Request) => string;
  /** The signed-in user's id and session, or null. */
  session: (req: Request) => { userId: string; claims: SessionClaims } | null;
  /** Starts a session for someone who has just proved who they are, and answers the request. */
  signIn: (res: Response, userId: string, opts: { name?: string | null; proof?: string | null; isNew?: boolean }) => Promise<void>;
  endSession: (res: Response) => void;
};

// Passkeys belong to the login site only, so no other page, not even on our own domains, can ask for one.
const RP_ID = () => process.env.PASSKEY_RP_ID || "id.grudge-studio.com";
const RP_ORIGIN = () => process.env.PASSKEY_ORIGIN || `https://${RP_ID()}`;
const CHALLENGE_MS = 5 * 60_000;
const MAX_PASSKEYS = 10;
// Every text costs money, so these are low. They count for a quarter of an hour.
const MAX_TEXTS = { toNumber: 5, fromAddress: 5, everyone: 100 };
/** Waiting passkey steps, each good for one try. In memory, like the phone codes: one server process. */
const steps = new Map<string, { challenge: string; userId: string | null; until: number }>();

function openStep(challenge: string, userId: string | null): string {
  const now = Date.now();
  for (const [k, v] of steps) if (v.until < now) steps.delete(k);
  if (steps.size > 20_000) steps.delete(steps.keys().next().value as string);
  const id = crypto.randomBytes(24).toString("base64url");
  steps.set(id, { challenge, userId, until: now + CHALLENGE_MS });
  return id;
}

function takeStep(id: unknown, userId: string | null): string {
  const step = typeof id === "string" ? steps.get(id) : undefined;
  if (typeof id === "string") steps.delete(id);
  if (!step || step.until < Date.now() || step.userId !== userId) throw new ProofError("That took too long. Try again.");
  return step.challenge;
}

let passkeyTable: Promise<unknown> | null = null;
async function sql<T = Record<string, any>>(text: string, params: unknown[] = []): Promise<T[]> {
  if (!pool) throw new ProofError("Accounts aren't available right now.", 503);
  passkeyTable ??= pool
    .query(
      `CREATE TABLE IF NOT EXISTS user_passkeys (
         id TEXT PRIMARY KEY,
         user_id VARCHAR NOT NULL,
         public_key BYTEA NOT NULL,
         counter BIGINT NOT NULL DEFAULT 0,
         transports TEXT,
         label TEXT,
         studio_proof TEXT,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         last_used_at TIMESTAMPTZ
       );
       CREATE INDEX IF NOT EXISTS user_passkeys_user_idx ON user_passkeys (user_id);`,
    )
    .catch((e) => {
      passkeyTable = null;
      throw e;
    });
  await passkeyTable;
  return (await pool.query(text, params)).rows as T[];
}

export const listPasskeys = (userId: string) =>
  sql<{ id: string; label: string | null; created_at: Date }>(
    `SELECT id, label, created_at FROM user_passkeys WHERE user_id = $1 ORDER BY created_at`,
    [userId],
  );

function deviceLabel(agent: string): string {
  const on = [
    [/iPhone/, "iPhone"], [/iPad/, "iPad"], [/Android/, "Android"], [/CrOS/, "Chromebook"],
    [/Mac OS X/, "Mac"], [/Windows/, "Windows PC"], [/Linux/, "Linux PC"],
  ].find(([re]) => (re as RegExp).test(agent));
  return on ? String(on[1]) : "This device";
}

export function registerAuthMethods(app: Express, h: Helpers): void {
  const fail = (res: Response, e: unknown, where: string) => {
    if (e instanceof ProofError) return res.status(e.status).json({ success: false, error: e.message });
    if (e instanceof LinkConflict) return res.status(409).json({ success: false, error: e.message });
    console.error(`[${where}]`, e instanceof Error ? e.message : "failed");
    return res.status(500).json({ success: false, error: "That didn't work. Try again." });
  };

  /**
   * Whoever adds a way to sign in. It has to be a session that began with a confirmed sign-in: otherwise an old session in
   * the wrong hands could be turned into a lasting key to the account.
   */
  const owner = (req: Request) => {
    const me = h.session(req);
    if (!me) throw new ProofError("Sign in first.");
    if (!isConfirmedSession(me.claims)) throw new ProofError("Sign out and sign in once more, then connect it.");
    return me;
  };
  /** Only our own pages can send JSON here (CORS), so a form on another site can't sign someone in as somebody else. */
  const limit = (req: Request, res: Response, next: NextFunction) => {
    if (req.method === "POST" && !req.is("application/json")) return res.status(415).json({ success: false, error: "Send JSON." });
    h.limit(req, res, next);
  };

  app.get("/api/auth/providers", (_req, res) => {
    const env = process.env;
    res.setHeader("Cache-Control", "no-store");
    res.json({
      puter: true,
      password: true,
      passkey: true,
      google: env.GOOGLE_CLIENT_ID?.trim() || null,
      discord: !!(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET),
      telegram: true,
      phone: phoneReady(),
      spawn: !!env.SPAWN_LOGIN_AGENT_TOKEN?.trim(),
      itch: !!env.ITCH_CLIENT_ID?.trim(),
      wallet: true,
    });
  });

  app.post("/api/auth/logout", (_req, res) => {
    h.endSession(res);
    res.json({ success: true });
  });

  // ── Google ───────────────────────────────────────────────────────
  app.post("/api/auth/google", limit, async (req, res) => {
    try {
      const audience = process.env.GOOGLE_CLIENT_ID?.trim();
      if (!audience) throw new ProofError("Google sign-in isn't set up here yet.", 501);
      const idToken = typeof req.body?.credential === "string" ? req.body.credential : "";
      const ticket = await new OAuth2Client().verifyIdToken({ idToken, audience }).catch(() => null);
      const who = ticket?.getPayload();
      if (!who?.sub) throw new ProofError("Google didn't confirm this sign-in. Try again.");
      const google = { id: who.sub, name: who.name || null, email: who.email_verified && who.email ? who.email.toLowerCase() : null };
      if (req.body?.link === true) {
        const me = owner(req);
        await stampGoogleLink(me.userId, google);
        return res.json({ success: true, linked: true });
      }
      const { user, isNew } = await resolveGoogleIdentity(google);
      await h.signIn(res, user.id, { name: google.name, proof: proofFor({ email: google.email }), isNew });
    } catch (e) {
      fail(res, e, "Auth/Google");
    }
  });

  // ── Phone ────────────────────────────────────────────────────────
  app.post("/api/auth/phone/send", limit, async (req, res) => {
    try {
      const phone = normalizePhone(req.body?.phone);
      if (!phoneReady()) throw new ProofError("Phone sign-in isn't set up here yet. Use another way to sign in.", 501);
      const free = h.allow(`phone:${h.ip(req)}`, MAX_TEXTS.fromAddress) && h.allow(`phone-to:${phone}`, MAX_TEXTS.toNumber) && h.allow("phone-all", MAX_TEXTS.everyone);
      if (!free) throw new ProofError("Too many codes were asked for. Try again in 15 minutes, or use another way to sign in.", 429);
      await sendPhoneCode(phone);
      res.json({ success: true, message: "Code sent" });
    } catch (e) {
      fail(res, e, "Auth/Phone/send");
    }
  });

  app.post("/api/auth/phone/verify", limit, async (req, res) => {
    try {
      const phone = normalizePhone(req.body?.phone);
      const me = req.body?.link === true ? owner(req) : null;
      if (!h.allow(`phone-try:${phone}`, 20)) throw new ProofError("Too many tries. Ask for a new code in 15 minutes.", 429);
      await checkPhoneCode(phone, String(req.body?.code ?? ""));
      if (me) {
        await stampPhoneLink(me.userId, phone);
        return res.json({ success: true, linked: true });
      }
      const { user, isNew } = await resolvePhoneIdentity(phone);
      await h.signIn(res, user.id, { isNew });
    } catch (e) {
      fail(res, e, "Auth/Phone/verify");
    }
  });

  // ── Passkeys ─────────────────────────────────────────────────────
  app.post("/api/auth/passkey/options", limit, async (req, res) => {
    try {
      if (req.body?.add !== true) {
        const options = await generateAuthenticationOptions({ rpID: RP_ID(), userVerification: "required" });
        return res.json({ success: true, step: openStep(options.challenge, null), options });
      }
      const me = owner(req);
      const [user] = await sql(`SELECT username, display_name, grudge_id FROM users WHERE id = $1`, [me.userId]);
      if (!user) throw new ProofError("Sign in first.");
      const mine = await listPasskeys(me.userId);
      if (mine.length >= MAX_PASSKEYS) throw new ProofError(`You can have up to ${MAX_PASSKEYS} passkeys. Remove one first.`, 409);
      const name = String(user.display_name || (/:/.test(user.username) ? user.grudge_id : user.username) || "Player");
      const options = await generateRegistrationOptions({
        rpName: "Grudge Studio",
        rpID: RP_ID(),
        userID: new TextEncoder().encode(me.userId),
        userName: name,
        userDisplayName: name,
        attestationType: "none",
        excludeCredentials: mine.map((k) => ({ id: k.id })),
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      });
      res.json({ success: true, step: openStep(options.challenge, me.userId), options });
    } catch (e) {
      fail(res, e, "Auth/Passkey/options");
    }
  });

  app.post("/api/auth/passkey/add", limit, async (req, res) => {
    try {
      const me = owner(req);
      const expectedChallenge = takeStep(req.body?.step, me.userId);
      const result = await verifyRegistrationResponse({
        response: req.body?.response,
        expectedChallenge,
        expectedOrigin: RP_ORIGIN(),
        expectedRPID: RP_ID(),
        requireUserVerification: true,
      }).catch(() => null);
      if (!result?.verified) throw new ProofError("Your device didn't confirm the passkey. Try again.");
      const { credential } = result.registrationInfo;
      const label = deviceLabel(req.get("User-Agent") || "");
      const added = await sql(
        `INSERT INTO user_passkeys (id, user_id, public_key, counter, transports, label, studio_proof)
         SELECT $1::text, $2::varchar, $3::bytea, $4::bigint, $5::text, $6::text, $7::text
         WHERE (SELECT COUNT(*) FROM user_passkeys WHERE user_id = $2::varchar) < ${MAX_PASSKEYS}
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [
          credential.id,
          me.userId,
          Buffer.from(credential.publicKey),
          credential.counter,
          (credential.transports || []).join(",") || null,
          label,
          // A passkey stands for the person who added it, so it carries what that session had proved.
          typeof me.claims?.sp === "string" ? me.claims.sp : null,
        ],
      );
      if (!added.length) throw new ProofError("That passkey is already in use, or you have reached the limit.", 409);
      res.json({ success: true, label });
    } catch (e) {
      fail(res, e, "Auth/Passkey/add");
    }
  });

  app.post("/api/auth/passkey/login", limit, async (req, res) => {
    try {
      const expectedChallenge = takeStep(req.body?.step, null);
      const id = typeof req.body?.response?.id === "string" ? req.body.response.id : "";
      const [key] = await sql(`SELECT * FROM user_passkeys WHERE id = $1`, [id]);
      if (!key) throw new ProofError("This passkey isn't connected to an account here. Sign in another way, then add it on your account page.");
      const result = await verifyAuthenticationResponse({
        response: req.body.response,
        expectedChallenge,
        expectedOrigin: RP_ORIGIN(),
        expectedRPID: RP_ID(),
        requireUserVerification: true,
        credential: { id: key.id, publicKey: new Uint8Array(key.public_key), counter: Number(key.counter) },
      }).catch(() => null);
      if (!result?.verified) throw new ProofError("Your device didn't confirm the passkey. Try again.");
      await sql(`UPDATE user_passkeys SET counter = GREATEST(counter, $2), last_used_at = NOW() WHERE id = $1`, [key.id, result.authenticationInfo.newCounter]);
      await h.signIn(res, key.user_id, { proof: key.studio_proof });
    } catch (e) {
      fail(res, e, "Auth/Passkey/login");
    }
  });

  app.delete("/api/auth/passkey/:id", limit, async (req, res) => {
    try {
      const me = h.session(req);
      if (!me) throw new ProofError("Sign in first.");
      const gone = await sql(`DELETE FROM user_passkeys WHERE id = $1 AND user_id = $2 RETURNING id`, [req.params.id, me.userId]);
      if (!gone.length) throw new ProofError("That passkey is already gone.", 404);
      res.json({ success: true });
    } catch (e) {
      fail(res, e, "Auth/Passkey/remove");
    }
  });

  // ── Telegram on an existing account ──────────────────────────────
  app.post("/api/auth/telegram-link", limit, async (req, res) => {
    try {
      const me = owner(req);
      await linkTelegramToUser(me.userId, await verifyTelegramIdToken(req.body?.id_token));
      res.json({ success: true, linked: true });
    } catch (e) {
      fail(res, e, "Auth/Telegram-link");
    }
  });
}
