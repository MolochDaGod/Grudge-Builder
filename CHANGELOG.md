# Changelog

Notable changes to Grudge-Builder (newest first).

## 2026-12-13 — TypeScript error cleanup (part 1)

- `npm run check` (tsc) errors: **173 → 143**. Type-only fixes with no runtime behavior change and no ts-ignore:
  - `client/src/pages/skill-tree.tsx`: hotbar state typed `Record<number, string | null>` (empty slots are `null`), `currentTree` typed as `WeaponSkillTree` so the grimoire `hasSubtrees`/`subtrees` fields type-check (22 errors).
  - `shared/definitions/statusEffects.ts`: added the optional `label` field the status-icon UI already reads (3).
  - Added `@types/matter-js` dev dependency (5).
- Remaining 143 are concentrated in `server/routes.ts` (24), `server/storage.ts` (13), `server/seed.ts` (11) and the island3d engine; many point at real bugs (e.g. undefined `qSafe`, missing `CampUnitSystem.setGetEnemies`) and need per-case review.
