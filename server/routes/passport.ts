/**
 * Passport: one portable view of a player's account, heroes and gear, for every Grudge game.
 *
 *   GET  /api/passport/scopes   what a game can ask for
 *   GET  /api/passport          the signed-in player's own view
 *   POST /api/passport/pass     the player gives one game a 15 minute read-only pass
 *   POST /api/passport/view     a game reads what its pass allows (body: the pass, as text or { pass })
 *
 * Ids: account = grudgeId, hero = character UUID (code = GRDG-… stamp), item = Grudge UUID.
 * See docs/GAME_PASSPORT.md.
 */
import express, { type Express } from "express";
import { storage } from "../storage";
import { authenticatedUserId, getJwtSecret, jwtVerifyCandidates, requireAuthFailClosed } from "../failClosedAuth";
import { readSpawnLink } from "../lib/identityLink";
import { PASS_MINUTES, PASS_SCOPES, cleanGame, cleanScopes, readPass, signPass, type PassScope } from "../lib/gamePass";

/** Different games name the same slot differently. Games read these names only. */
const SLOTS: Record<string, string> = {
  helm: "head", head: "head", shoulder: "shoulders", shoulders: "shoulders", chest: "chest", body: "chest",
  hands: "hands", gloves: "hands", legs: "legs", feet: "feet", boots: "feet", back: "back", cape: "back",
  mainhand: "mainHand", main: "mainHand", weapon: "mainHand", offhand: "offHand", off: "offHand", shield: "offHand",
  ring: "ring", ring1: "ring", ring2: "ring2", neck: "neck", necklace: "neck", relic: "relic", trinket: "relic",
};
export const portableSlot = (slot: string) => SLOTS[slot.toLowerCase().replace(/[^a-z0-9]/g, "")] || slot;

export async function buildPassport(userId: string, scopes: PassScope[], onlyHero: string | null = null) {
  const has = (s: PassScope) => scopes.includes(s);
  const [user, account] = await Promise.all([storage.getUser(userId), storage.getAccountByUserId(userId)]);
  if (!user || !account) return null;
  const out: Record<string, unknown> = { version: 1, scopes };

  if (has("profile")) {
    out.account = { grudgeId: user.grudgeId || account.grudgeId || null, name: account.displayName || "Player", avatar: account.avatarUrl || null };
  }
  if (has("spawn")) {
    const s = await readSpawnLink(userId);
    out.spawn = s?.spawnUserId ? { userId: s.spawnUserId, username: s.spawnUsername } : null;
  }
  if (has("characters") || has("equipment")) {
    const heroes = (await storage.getCharacters(userId)).filter((c) => !onlyHero || c.id === onlyHero);
    const ledger = has("equipment") ? await storage.getAccountUuids(account.id, "ACTIVE") : [];
    const defs = new Map<string, any>();
    if (has("equipment")) {
      const ids = new Set(heroes.flatMap((c) => Object.values(c.equipment || {})).filter((x): x is string => typeof x === "string" && !!x));
      await Promise.all(Array.from(ids).map(async (id) => defs.set(id, await storage.getItem(id).catch(() => undefined))));
    }
    out.characters = heroes.map((c) => {
      const hero: Record<string, unknown> = { id: c.id, code: c.grudgeCode || null, name: c.name };
      if (has("characters")) {
        Object.assign(hero, { era: c.gameEra, race: c.raceId, class: c.classId, level: c.level, active: c.activeForEra, guildId: c.guildId || null, avatar: c.avatarUrl || null, look: c.model3d || null });
      }
      if (has("equipment")) {
        const used = new Set<string>();
        hero.equipment = Object.entries(c.equipment || {}).flatMap(([slot, itemId]) => {
          if (typeof itemId !== "string" || !itemId) return [];
          const d = defs.get(itemId);
          // Only a record on this account counts. One worn by this hero goes before an unworn one.
          const own = ledger.filter((u) => !used.has(u.grudgeUuid) && u.itemId === itemId);
          const rec = own.find((u) => u.currentCharacterId === c.id) || own.find((u) => !u.currentCharacterId);
          if (rec) used.add(rec.grudgeUuid);
          return [{ slot: portableSlot(slot), itemId, uuid: rec?.grudgeUuid || null, name: d?.name || rec?.itemName || itemId, kind: d?.type || null, subKind: d?.subType || null, tier: d?.tier ?? (rec?.itemTier ? Number(rec.itemTier.replace(/\D/g, "")) : null), rarity: d?.rarity || null, stats: d?.stats || null }];
        });
      }
      return hero;
    });
  }
  if (has("bag")) {
    const [items, res] = await Promise.all([storage.getAccountInventory(account.id), storage.getAccountResources(account.id)]);
    out.bag = { items: items.map((i) => ({ id: i.id, itemId: i.itemId, quantity: i.quantity, tier: i.tier, quality: i.quality, boundTo: i.boundToCharacterId })), materials: res?.resources || {} };
  }
  return out;
}

export function registerPassportRoutes(app: Express): void {
  app.get("/api/passport/scopes", (_req, res) => {
    res.json({ scopes: PASS_SCOPES, passMinutes: PASS_MINUTES });
  });

  app.get("/api/passport", requireAuthFailClosed, async (req, res) => {
    try {
      const userId = authenticatedUserId(req);
      if (!userId) return res.status(401).json({ error: "Authentication required" });
      await storage.getOrCreateAccountForUser(userId);
      const view = await buildPassport(userId, cleanScopes(req.query.scopes || Object.keys(PASS_SCOPES)));
      res.setHeader("Cache-Control", "no-store");
      return view ? res.json(view) : res.status(404).json({ error: "Account not found" });
    } catch (e) {
      console.error("[passport]", e);
      return res.status(500).json({ error: "Failed to load passport" });
    }
  });

  app.post("/api/passport/pass", requireAuthFailClosed, async (req, res) => {
    try {
      const userId = authenticatedUserId(req);
      if (!userId) return res.status(401).json({ error: "Authentication required" });
      // JSON only: a form on another site can't send it without our CORS list.
      if (!req.is("application/json")) return res.status(415).json({ error: "JSON required" });
      const game = cleanGame(req.body?.game);
      const scopes = cleanScopes(req.body?.scopes);
      if (!game || !scopes.length) return res.status(400).json({ error: "game and scopes are required", scopes: PASS_SCOPES });
      const characterId = typeof req.body?.characterId === "string" && req.body.characterId ? req.body.characterId : null;
      if (characterId) {
        const c = await storage.getCharacter(characterId);
        if (!c || c.userId !== userId) return res.status(403).json({ error: "Character does not belong to your account" });
      }
      const secret = getJwtSecret();
      if (!secret) return res.status(503).json({ error: "auth_misconfigured" });
      res.setHeader("Cache-Control", "no-store");
      return res.json({ pass: signPass({ userId, game, scopes, characterId }, secret), game, scopes, characterId, expiresIn: PASS_MINUTES * 60 });
    } catch (e) {
      console.error("[passport/pass]", e);
      return res.status(500).json({ error: "Failed to make a pass" });
    }
  });

  // Open to every origin: the pass is the only key, no cookie is read, and it can only be used to look.
  app.post("/api/passport/view", express.text({ type: "text/plain", limit: "4kb" }), async (req, res) => {
    res.removeHeader("Access-Control-Allow-Credentials");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store");
    try {
      const pass = readPass(typeof req.body === "string" ? req.body.trim() : req.body?.pass, jwtVerifyCandidates());
      if (!pass) return res.status(401).json({ error: "Pass is not valid or has run out" });
      const view = await buildPassport(pass.userId, pass.scopes, pass.characterId);
      return view ? res.json({ game: pass.game, ...view }) : res.status(404).json({ error: "Account not found" });
    } catch (e) {
      console.error("[passport/view]", e);
      return res.status(500).json({ error: "Failed to load passport" });
    }
  });
}
