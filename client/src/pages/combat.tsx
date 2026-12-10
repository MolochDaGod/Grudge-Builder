/**
 * /combat — opens Spawn Grudge Warlords.
 * Spawn refuses to be framed on grudgewarlords.com, so this page goes there.
 * The 4-character deck stays on /airship-zone.
 */
import { useEffect } from "react";
import { getActiveCharacterId } from "@/lib/warlordsOnboarding";

const PLAY = "https://www.spawn.co/@racalvin/grudge-warlords/play";

export default function CombatPage() {
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const id = (q.get("characterId") || getActiveCharacterId() || "").trim();
    const next = new URL(PLAY);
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
