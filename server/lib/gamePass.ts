/**
 * Grudge pass: a short-lived, read-only ticket that lets one game see chosen parts of a player's
 * account (hero, gear, Spawn name…) without ever holding the player's login.
 *
 * A pass is signed with its own key, derived from the session secret. So nothing that accepts a
 * login session accepts a pass, and a login session is never a valid pass.
 */
import { createHash } from "crypto";
import jwt from "jsonwebtoken";

export const PASS_SCOPES = {
  profile: "Your player name, Grudge ID and picture",
  spawn: "Your Spawn name and Spawn ID",
  characters: "Your heroes: name, race, class, level and looks",
  equipment: "What your heroes wear, with each item's Grudge UUID",
  bag: "Your shared bag and materials",
} as const;
export type PassScope = keyof typeof PASS_SCOPES;

export const PASS_MINUTES = 15;
const ISSUER = "grudge-pass";

export type GamePass = { userId: string; game: string; scopes: PassScope[]; characterId: string | null };

const keyFor = (secret: string) => createHash("sha256").update(`${secret}|${ISSUER}`).digest("hex");

/** Known scopes only, each once, in a fixed order. */
export function cleanScopes(wanted: unknown): PassScope[] {
  const list = Array.isArray(wanted) ? wanted : typeof wanted === "string" ? wanted.split(/[\s,]+/) : [];
  return (Object.keys(PASS_SCOPES) as PassScope[]).filter((s) => list.includes(s));
}

/** "@racalvin/grudge-warlords", "warlords", "games.grudge-studio.com" — a name, never a URL or markup. */
export function cleanGame(game: unknown): string {
  const g = typeof game === "string" ? game.trim().toLowerCase() : "";
  return /^@?[a-z0-9][a-z0-9._/-]{0,79}$/.test(g) ? g : "";
}

export function signPass(p: GamePass, secret: string): string {
  return jwt.sign({ game: p.game, scp: p.scopes, cid: p.characterId }, keyFor(secret), {
    algorithm: "HS256", subject: p.userId, issuer: ISSUER, expiresIn: PASS_MINUTES * 60,
  });
}

/** Null for anything that is not a live pass. `game`, when given, must be the one it was made for. */
export function readPass(token: unknown, secrets: string[], game = ""): GamePass | null {
  if (typeof token !== "string" || token.length < 40 || token.length > 2000) return null;
  for (const s of secrets.filter(Boolean)) {
    try {
      const d = jwt.verify(token, keyFor(s), { algorithms: ["HS256"], issuer: ISSUER }) as jwt.JwtPayload;
      if (!d.sub || !d.exp || (game && d.game !== game)) return null;
      return { userId: d.sub, game: String(d.game || ""), scopes: cleanScopes(d.scp), characterId: d.cid || null };
    } catch { /* try the next secret */ }
  }
  return null;
}
