/**
 * Grudge ID JWT issuer/audience policy for the live ID/API server.
 *
 * Same policy as grudge-backend server/lib/grudge-jwt.ts (PR #8):
 *   - iss: if present, must equal GRUDGE_JWT_ISSUER (default https://id.grudge-studio.com).
 *          if absent, accepted as a legacy token unless GRUDGE_JWT_REQUIRE_ISS_AUD=1.
 *   - aud: if present, must be GRUDGE_JWT_AUDIENCE (default "grudge-studio", comma list ok)
 *          or, for launch tokens (type: "launch"), an http(s) URL on a Grudge studio host.
 *          if absent, same legacy rule as iss.
 *   - GRUDGE_JWT_REQUIRE_ISS_AUD=1 (or "true") makes iss and aud mandatory.
 *
 * Live session tokens carry no iss/aud today, so the check is permissive by default.
 */
import jwt from "jsonwebtoken";

export const GRUDGE_JWT_ISSUER =
  process.env.GRUDGE_JWT_ISSUER || "https://id.grudge-studio.com";

export const GRUDGE_JWT_AUDIENCES: string[] = (
  process.env.GRUDGE_JWT_AUDIENCE || "grudge-studio"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export function grudgeJwtStrict(): boolean {
  return (
    process.env.GRUDGE_JWT_REQUIRE_ISS_AUD === "1" ||
    process.env.GRUDGE_JWT_REQUIRE_ISS_AUD === "true"
  );
}

const STUDIO_HOST_SUFFIXES = [
  "grudge-studio.com",
  "grudgestudio.com",
  "grudgeplatform.com",
  "grudgeplatform.io",
  "grudgewarlords.com",
];

export interface GrudgeJwtClaims {
  iss?: string;
  aud?: string | string[];
  type?: string;
  [k: string]: unknown;
}

export type ClaimCheck = { ok: true } | { ok: false; reason: string };

function isStudioAudienceUrl(aud: string): boolean {
  let u: URL;
  try {
    u = new URL(aud);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1") {
    return u.protocol === "http:" || u.protocol === "https:";
  }
  if (u.protocol !== "https:") return false;
  return STUDIO_HOST_SUFFIXES.some((s) => host === s || host.endsWith("." + s));
}

/** Validate iss/aud of an already signature-verified payload. */
export function checkIssuerAudience(
  claims: GrudgeJwtClaims,
  opts: { strict?: boolean } = {},
): ClaimCheck {
  const strict = opts.strict ?? grudgeJwtStrict();

  if (claims.iss === undefined || claims.iss === null || claims.iss === "") {
    if (strict) return { ok: false, reason: "missing issuer" };
  } else if (claims.iss !== GRUDGE_JWT_ISSUER) {
    return { ok: false, reason: "issuer mismatch" };
  }

  if (
    claims.aud === undefined ||
    claims.aud === null ||
    (Array.isArray(claims.aud) && claims.aud.length === 0)
  ) {
    if (strict) return { ok: false, reason: "missing audience" };
  } else {
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const isLaunch = claims.type === "launch";
    const ok = auds.some(
      (a) =>
        typeof a === "string" &&
        (GRUDGE_JWT_AUDIENCES.includes(a) || (isLaunch && isStudioAudienceUrl(a))),
    );
    if (!ok) return { ok: false, reason: "audience mismatch" };
  }
  return { ok: true };
}

export class GrudgeJwtClaimError extends jwt.JsonWebTokenError {}

/**
 * Drop-in for jwt.verify that also enforces the iss/aud policy.
 * Throws (like jwt.verify) when the signature fails or iss/aud is rejected.
 */
export function verifyGrudgeJwt(
  token: string,
  secret: jwt.Secret,
  options?: jwt.VerifyOptions,
): string | jwt.JwtPayload {
  const decoded = jwt.verify(token, secret, options);
  if (typeof decoded !== "string") {
    const check = checkIssuerAudience(decoded as GrudgeJwtClaims);
    if (!check.ok) throw new GrudgeJwtClaimError(`jwt ${check.reason}`);
  }
  return decoded;
}
