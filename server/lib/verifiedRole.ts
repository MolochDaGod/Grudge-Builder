/**
 * Studio admin rights come from one place: a sign-in that Puter or Discord confirmed.
 *
 * On such a sign-in the confirmed name or email is saved in users.studio_proof. Each time a session is made the proof is
 * checked against the allowlist again, so taking someone off the list takes their rights away at their next sign-in.
 * Names, display names and emails that players type in themselves never count.
 */
import { isStudioAdminRole, normalizeAdminToken, resolveStudioRole, type StudioRole } from "../../shared/fleet/adminAllowlist";

// Loaded on use, so the rules above can be tested without a database.
const database = async () => (await import("../db")).pool;

/** Sessions made before roles were confirmed carry no `rv`, and their admin claims are ignored. */
export const ROLE_VERSION = 2;

export type Proof = { puterUsername?: string | null; email?: string | null };

export function proofFor(p: Proof): string | null {
  const byName = resolveStudioRole({ username: p.puterUsername });
  const byEmail = resolveStudioRole({ email: p.email });
  if (isStudioAdminRole(byEmail) && (byEmail === "master" || !isStudioAdminRole(byName))) {
    return `email:${normalizeAdminToken(p.email)}`;
  }
  return isStudioAdminRole(byName) ? `puter:${normalizeAdminToken(p.puterUsername)}` : null;
}

export function roleForProof(proof: string | null | undefined, grudgeId?: string | null): StudioRole {
  const s = String(proof || "");
  return resolveStudioRole({
    username: s.startsWith("puter:") ? s.slice(6) : null,
    email: s.startsWith("email:") ? s.slice(6) : null,
    grudgeId, // GRUDGE_ADMIN_GRUDGE_IDS, set by the operator
  });
}

/** Names on the allowlist can't be taken as a username or display name by anyone else. */
export function isReservedName(name: string | null | undefined): boolean {
  return isStudioAdminRole(resolveStudioRole({ username: normalizeAdminToken(name) }));
}

export function isReservedEmail(email: string | null | undefined): boolean {
  return isStudioAdminRole(resolveStudioRole({ email }));
}

/** Saves the proof after a confirmed sign-in, when it is one that gives admin rights. */
export async function rememberProof(userId: string, p: Proof): Promise<void> {
  const proof = proofFor(p);
  const pool = await database();
  if (!pool) return;
  if (!proof) {
    // A Puter account that changed its name no longer stands for the old one.
    if (p.puterUsername) await pool.query(`UPDATE users SET studio_proof = NULL WHERE id = $1 AND studio_proof LIKE 'puter:%'`, [userId]);
    return;
  }
  await pool.query(`UPDATE users SET studio_proof = $2 WHERE id = $1`, [userId, proof]);
}

/**
 * What a session may say about its owner. Other Grudge services read the email and name from it, so the email is there only
 * when a provider confirmed it, and a name on the allowlist only for the person it belongs to.
 */
export async function sessionFacts(userId: string): Promise<{ role: StudioRole; email: string | null }> {
  const pool = await database();
  if (!pool) return { role: "player", email: null };
  const { rows } = await pool.query(
    `SELECT studio_proof, grudge_id,
            CASE WHEN email_verified_at IS NOT NULL THEN lower(email)
                 WHEN discord_verified THEN lower(discord_email)
                 WHEN puter_email_verified THEN lower(puter_email) END AS email
     FROM users WHERE id = $1 LIMIT 1`,
    [userId],
  );
  return rows[0]
    ? { role: roleForProof(rows[0].studio_proof, rows[0].grudge_id), email: rows[0].email || null }
    : { role: "player", email: null };
}

export async function studioRoleOf(userId: string): Promise<StudioRole> {
  return (await sessionFacts(userId)).role;
}

/** Admin rights from a session whose signature has already been checked. */
export function isAdminClaims(claims: { role?: unknown; rv?: unknown } | null | undefined): boolean {
  return claims?.rv === ROLE_VERSION && typeof claims.role === "string" && isStudioAdminRole(claims.role);
}
