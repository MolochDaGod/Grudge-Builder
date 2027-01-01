/**
 * Studio admin rights come from one place: a sign-in that Puter or Discord confirmed.
 *
 * The confirmed name or email travels inside the signed session as `sp`. It is checked against the allowlist each time the
 * session is used or renewed, so taking someone off the list takes their rights away at once. Signing in to the same
 * account another way gives no rights, and names or emails that players type in themselves never count.
 */
import { isStudioAdminRole, normalizeAdminToken, resolveStudioRole, type StudioRole } from "../../shared/fleet/adminAllowlist";

// Loaded on use, so the rules can be tested without a database.
const database = async () => (await import("../db")).pool;

/** Sessions that began with a confirmed sign-in carry `rv: 2`. Older ones keep working, without studio rights or linking. */
export const ROLE_VERSION = 2;

export type SessionClaims = { rv?: unknown; sp?: unknown; grudgeId?: unknown } | null | undefined;
export type Proof = { puterUsername?: string | null; email?: string | null };

export function proofFor(p: Proof): string | null {
  const byName = resolveStudioRole({ username: p.puterUsername });
  const byEmail = resolveStudioRole({ email: p.email });
  if (isStudioAdminRole(byEmail) && (byEmail === "master" || !isStudioAdminRole(byName))) {
    return `email:${normalizeAdminToken(p.email)}`;
  }
  return isStudioAdminRole(byName) ? `puter:${normalizeAdminToken(p.puterUsername)}` : null;
}

export function roleForProof(proof: unknown, grudgeId?: string | null): StudioRole {
  const s = typeof proof === "string" ? proof : "";
  return resolveStudioRole({
    username: s.startsWith("puter:") ? s.slice(6) : null,
    email: s.startsWith("email:") ? s.slice(6) : null,
    grudgeId, // GRUDGE_ADMIN_GRUDGE_IDS, set by the operator
  });
}

/** True when a session began with a sign-in that proved who the person is. */
export function isConfirmedSession(claims: SessionClaims): boolean {
  return claims?.rv === ROLE_VERSION;
}

/** The studio role of a session whose signature has already been checked. */
export function roleOfSession(claims: SessionClaims): StudioRole {
  return isConfirmedSession(claims)
    ? roleForProof(claims?.sp, typeof claims?.grudgeId === "string" ? claims.grudgeId : null)
    : "player";
}

export function isAdminClaims(claims: SessionClaims): boolean {
  return isStudioAdminRole(roleOfSession(claims));
}

/** Names on the allowlist can't be taken as a username or display name by anyone else. */
export function isReservedName(name: string | null | undefined): boolean {
  return isStudioAdminRole(resolveStudioRole({ username: normalizeAdminToken(name) }));
}

export function isReservedEmail(email: string | null | undefined): boolean {
  return isStudioAdminRole(resolveStudioRole({ email }));
}

/**
 * The email a session may name. Other Grudge services read it from there, so only one that a provider confirmed counts.
 */
export async function confirmedEmailOf(userId: string): Promise<string | null> {
  const pool = await database();
  if (!pool) return null;
  const { rows } = await pool.query(
    `SELECT CASE WHEN email_verified_at IS NOT NULL THEN lower(email)
                 WHEN discord_verified THEN lower(discord_email)
                 WHEN puter_email_verified THEN lower(puter_email) END AS email
     FROM users WHERE id = $1 LIMIT 1`,
    [userId],
  );
  return rows[0]?.email || null;
}
