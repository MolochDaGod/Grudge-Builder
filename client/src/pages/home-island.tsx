/**
 * /home-island — opens the owner's live Grudge Warlords world on Spawn.
 * Server-side: vercel.json 302 → SPAWN_WARLORDS_WORLD_URL.
 * This page is a client-side safety net for SPA navigations that skip Vercel.
 */
import { useEffect } from "react";
import {
  SPAWN_WARLORDS_WORLD_URL,
  spawnWarlordsWorldUrl,
} from "@shared/fleet";
import { getActiveCharacterId } from "@/lib/warlordsOnboarding";

export default function HomeIslandPage() {
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const id = (
      q.get("characterId") ||
      getActiveCharacterId() ||
      ""
    ).trim();
    const from = (q.get("from") || "").trim();
    const islandId = (q.get("islandId") || "").trim();
    const next = spawnWarlordsWorldUrl({
      characterId: id || undefined,
      from: from || undefined,
      islandId: islandId || undefined,
      era: id ? "warlords" : undefined,
    });
    window.location.replace(next);
  }, []);

  return (
    <main
      style={{
        minHeight: "100vh",
        margin: 0,
        background: "#070604",
        color: "#e4c078",
        display: "grid",
        placeItems: "center",
        fontFamily: "Georgia, serif",
      }}
    >
      <p>Opening home island on Spawn…</p>
      <p style={{ fontSize: 12, opacity: 0.7 }}>
        <a href={SPAWN_WARLORDS_WORLD_URL} style={{ color: "#e4c078" }}>
          Continue to Spawn
        </a>
      </p>
    </main>
  );
}
