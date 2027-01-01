/**
 * Sign in with itch.io, and connect itch.io to a signed-in Grudge account.
 *
 *   GET /api/auth/itch/start      sends the player to itch.io   (?redirect_uri=…, or ?link=1 to connect)
 *   GET /api/auth/itch/callback   itch.io sends them back here  (this exact address goes in the itch.io app's settings)
 *
 * Switched on by ITCH_CLIENT_ID, a public value from https://itch.io/user/settings/oauth-apps. itch.io has no client secret.
 */
import crypto from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { ProofError, verifyItchCode } from "../lib/providerProof";
import { LinkConflict, resolveItchIdentity, stampItchLink } from "../lib/identityLink";

type Helpers = {
  secret: string;
  limit: (req: Request, res: Response, next: NextFunction) => void;
  /** Where to go afterwards: one of our own addresses, whatever was asked for. */
  returnUrl: (req: Request) => string;
  /** The signed-in user's id, and whether that session began with a confirmed sign-in. */
  session: (req: Request) => { userId: string; confirmed: boolean } | null;
  /** Starts a session and sends the player back to the game or site they came from. */
  finish: (res: Response, userId: string, returnUrl: string, name: string) => Promise<void>;
};

/** One for each sign-in under way, so two tabs don't end each other. */
const cookieName = (state: string) => `grudge_itch_${state.slice(0, 12)}`;
const MINUTES = 10;
const PATH = "/api/auth/itch";
const clientId = () => process.env.ITCH_CLIENT_ID?.trim() || "";
const redirectUri = () => process.env.ITCH_REDIRECT_URI || "https://id.grudge-studio.com/api/auth/itch/callback";
const b64 = (n: number) => crypto.randomBytes(n).toString("base64url");

/** What this browser started. It stays in this browser, so nobody can finish a sign-in that someone else began. */
type Started = { type: "itch"; state: string; verifier: string; back: string; linkTo: string | null };

function readCookie(req: Request, state: string): string {
  const name = `${cookieName(state)}=`;
  return (req.get("Cookie") || "").split(/;\s*/).find((c) => c.startsWith(name))?.slice(name.length) || "";
}

function writeCookie(res: Response, state: string, value: string): void {
  const secure = process.env.NODE_ENV === "production" || process.env.FORCE_SECURE_COOKIES === "1" ? "; Secure" : "";
  res.append("Set-Cookie", `${cookieName(state)}=${value}; Path=${PATH}; Max-Age=${value ? MINUTES * 60 : 0}; HttpOnly; SameSite=Lax${secure}`);
}

export function registerItchLogin(app: Express, h: Helpers): void {
  app.get(`${PATH}/start`, h.limit, (req, res) => {
    if (!clientId() || !h.secret) return res.redirect("/login?itch=off");
    const link = req.query.link === "1";
    const me = link ? h.session(req) : null;
    if (link && !me) return res.redirect("/login");
    if (me && !me.confirmed) return res.redirect("/account?itch=signin");
    const started: Started = { type: "itch", state: b64(24), verifier: b64(48), back: h.returnUrl(req), linkTo: me?.userId ?? null };
    writeCookie(res, started.state, jwt.sign(started, h.secret, { algorithm: "HS256", expiresIn: `${MINUTES}m` }));
    const q = new URLSearchParams({
      client_id: clientId(),
      scope: "profile:me",
      response_type: "code",
      redirect_uri: redirectUri(),
      state: started.state,
      code_challenge: crypto.createHash("sha256").update(started.verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    res.setHeader("Cache-Control", "no-store");
    res.redirect(`https://itch.io/user/oauth?${q}`);
  });

  app.get(`${PATH}/callback`, h.limit, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const state = typeof req.query.state === "string" && /^[\w-]{32}$/.test(req.query.state) ? req.query.state : "";
    let started: Started | null = null;
    try {
      const c = jwt.verify(readCookie(req, state), h.secret, { algorithms: ["HS256"] }) as Started;
      if (c.type === "itch" && c.state === state) started = c;
    } catch {
      /* missing, old or changed */
    }
    if (state) writeCookie(res, state, ""); // one try each
    const linkTo = started?.linkTo ?? null;
    const say = (result: string) => res.redirect(`${linkTo ? "/account" : "/login"}?itch=${result}`);
    if (!started) return say("failed");
    if (req.query.error) return say("cancelled");
    // Whoever started connecting must still be the one signed in here.
    if (linkTo && h.session(req)?.userId !== linkTo) return say("signin");
    try {
      const who = await verifyItchCode({ code: req.query.code, verifier: started.verifier, clientId: clientId(), redirectUri: redirectUri() });
      if (linkTo) {
        await stampItchLink(linkTo, who);
        return say("connected");
      }
      const { user } = await resolveItchIdentity(who);
      await h.finish(res, user.id, started.back, who.name || who.username);
    } catch (e) {
      if (e instanceof LinkConflict) return say("taken");
      if (!(e instanceof ProofError)) console.error("[Auth/Itch]", e instanceof Error ? e.message : "failed");
      say("failed");
    }
  });
}
