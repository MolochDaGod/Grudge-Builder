/**
 * /combat — opens Spawn Grudge Warlords.
 * Spawn refuses to be framed on grudgewarlords.com, so this page goes there.
 * The 4-character deck stays on /airship-zone.
 */
import { useEffect } from "react";
import { SPAWN_WARLORDS_PLAY_URL } from "@shared/fleet";
import { getActiveCharacterId } from "@/lib/warlordsOnboarding";

export default function CombatPage() {
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const id = (q.get("characterId") || getActiveCharacterId() || "").trim();
    const next = new URL(SPAWN_WARLORDS_PLAY_URL);
    if (id) {
      next.searchParams.set("characterId", id);
      next.searchParams.set("era", "warlords");
    }
    window.location.replace(next.toString());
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
      <p>Opening Grudge Warlords</p>
    </main>
  );
}
