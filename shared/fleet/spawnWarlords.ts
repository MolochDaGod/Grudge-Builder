/**
 * Live Grudge Warlords world on Spawn (engine 6).
 * ONE TRUTH for published play URL — do not hardcode spawn.co paths elsewhere.
 *
 * Resolve: world @racalvin/grudge-warlords
 * Prefer the published world URL (not the @dev editor).
 */

export const SPAWN_WARLORDS = {
  handle: "@racalvin/grudge-warlords",
  appId: "a27d3ad2-42e3-425b-99c9-a5b78059342a",
  worldId: "591fc04c-b7fc-4d47-a1bb-040de3321d27",
  /** Published world page — canonical home-island / live play destination */
  worldUrl: "https://www.spawn.co/@racalvin/grudge-warlords",
  /** Direct play entry (used by /combat redirect) */
  playUrl: "https://www.spawn.co/@racalvin/grudge-warlords/play",
} as const;

/** Canonical published Spawn world URL (home island live play). */
export const SPAWN_WARLORDS_WORLD_URL = SPAWN_WARLORDS.worldUrl;

/** Spawn play entry (Combat address). */
export const SPAWN_WARLORDS_PLAY_URL = SPAWN_WARLORDS.playUrl;

/** Build Spawn world URL with optional handoff query (characterId, from, …). */
export function spawnWarlordsWorldUrl(
  query?: Record<string, string | undefined | null>,
): string {
  const u = new URL(SPAWN_WARLORDS_WORLD_URL);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v != null && v !== "") u.searchParams.set(k, String(v));
    }
  }
  return u.toString();
}
