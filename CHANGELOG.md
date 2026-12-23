# Changelog

Notable changes to Grudge-Builder (newest first).

## 2026-12-22 — TypeScript errors to 0 + permissive JWT iss/aud check

- `npm run check` (tsc) errors: **143 → 0**. `.tsc-baseline.json` lowered to 0. No `ts-ignore`/`ts-nocheck`, and no new `any`.
  - Real bugs fixed along the way:
    - `CinemaShipDestroy`: undefined `qSafe` → `q`.
    - Airship deck NPCs now use the 3pirates body factory (`createPirateDeckNpc`) that the code already imported.
    - `CampUnitSystem.setGetEnemies` added.
    - Spell FX presets `spell_fire_trail` / `spell_fire_projectile` added; before, they silently fell back to `attack_burst`.
    - `silents` BGM track registered for the airship zone.
    - `CharacterController3D.setFacingYaw` added for the tutorial.
    - Phantom browser SDK v2: `providerType` replaced by `providers`.
    - `METADATA_UPDATED` added to `UUID_EVENT_TYPES`.
    - Treaty signed-in check now uses `getToken()`.
  - Added `server/ai/gruda-ai-router/server/ai-router.d.mts` (default export typed as Express `Router`) so a clean checkout type-checks; without it CI reports TS7016 on `server/routes.ts`.
  - Behavior-neutral cleanups: dead `service` literal on island-server `/` (always overwritten by status), dead `provider !== "trader"` comparison (trader vaults are marked by label).
- **JWT issuer/audience check (permissive)**, same policy as grudge-backend PR #8. New `server/lib/grudgeJwt.ts`; every server `jwt.verify` call goes through `verifyGrudgeJwt`.
  - A present `iss` must equal `GRUDGE_JWT_ISSUER` (default `https://id.grudge-studio.com`).
  - A present `aud` must be in `GRUDGE_JWT_AUDIENCE` (default `grudge-studio`), or be a studio app URL for `type: "launch"` tokens.
  - Missing `iss`/`aud` is accepted, because live session tokens carry neither.
  - `GRUDGE_JWT_REQUIRE_ISS_AUD=1` turns on strict mode.
  - Tests: `server/grudgeJwtClaims.test.ts`.

## 2026-12-13 — TypeScript error cleanup (part 1)

- `npm run check` (tsc) errors: **173 → 143**. Type-only fixes with no runtime behavior change and no ts-ignore:
  - `client/src/pages/skill-tree.tsx`: hotbar state typed `Record<number, string | null>` (empty slots are `null`), `currentTree` typed as `WeaponSkillTree` so the grimoire `hasSubtrees`/`subtrees` fields type-check (22 errors).
  - `shared/definitions/statusEffects.ts`: added the optional `label` field the status-icon UI already reads (3).
  - Added `@types/matter-js` dev dependency (5).
- Remaining 143 are concentrated in `server/routes.ts` (24), `server/storage.ts` (13), `server/seed.ts` (11) and the island3d engine; many point at real bugs (e.g. undefined `qSafe`, missing `CampUnitSystem.setGetEnemies`) and need per-case review.
