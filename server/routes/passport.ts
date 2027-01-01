/**
 * Passport: one portable view of a player's account, heroes and gear, for every Grudge game.
 *
 *   GET  /api/passport/scopes   what a game can ask for
 *   GET  /api/passport          the signed-in player's own view
 *   POST /api/passport/pass     the player gives one game a 15 minute read-only pass
 *   POST /api/passport/view     a game reads what its pass allows (body: the pass as text, or { pass, game } as JSON)
 *
 * Ids: account = grudgeId, hero = character UUID (code = GRDG-… stamp), item = Grudge UUID.
 * See docs/GAME_PASSPORT.md.
 */
import express, { type Express } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { items, uuidLedger } from "@shared/schema";
import { db } from "../db";
import { storage } from "../storage";
import { authenticatedUserId, getJwtSecret, jwtVerifyCandidates, requireAuthFailClosed } from "../failClosedAuth";
import { readSpawnLink } from "../lib/identityLink";
import { PASS_MINUTES, PASS_SCOPES, cleanGame, cleanScopes, readPass, signPass, type PassScope } from "../lib/gamePass";

/** Different games name the same slot differently. Games read these names only. */
const SLOTS: Record<string, string> = {
  helm: "head", head: "head", shoulder: "shoulders", shoulders: "shoulders", chest: "chest", body: "chest",
  hands: "hands", gloves: "hands", wrist: "hands", waist: "waist", belt: "waist", legs: "legs", feet: "feet", boots: "feet", back: "back", cape: "back",
  mainhand: "mainHand", main: "mainHand", weapon: "mainHand", offhand: "offHand", off: "offHand", shield: "offHand", secondaryweapon: "spareWeapon",
  ring: "ring", ring1: "ring", accessory1: "ring", ring2: "ring2", neck: "neck", necklace: "neck", accessory2: "neck", relic: "relic", trinket: "relic",
};
/** Null for a slot that has no shared name: games could not place it. */
export const portableSlot = (slot: string): string | null => SLOTS[slot.toLowerCase().replace(/[^a-z0-9]/g, "")] ?? null;

type Record_ = { uuid: string; itemId: string | null; itemName: string | null; itemTier: string | null; hero: string | null };
const tierOf = (t: string | null) => (t && /\d/.test(t) ? Number(t.replace(/\D/g, "")) : null);

/** The account's live item records. Drops keep their catalog id in the first event, so that one is looked up too. */
async function liveRecords(accountId: string): Promise<Record_[]> {
  const rows = (await storage.getAccountUuids(accountId, "ACTIVE")).filter((u) => u.isValid);
  if (!rows.length) return [];
  const made = await db
    .select({ uuid: uuidLedger.grudgeUuid, meta: uuidLedger.metadata })
    .from(uuidLedger)
    .where(and(inArray(uuidLedger.grudgeUuid, rows.map((r) => r.grudgeUuid)), eq(uuidLedger.eventType, "CREATED")));
  const first = new Map(made.map((m) => [m.uuid, (m.meta as { originalItemId?: string } | null)?.originalItemId]));
  return rows.map((r) => ({ uuid: r.grudgeUuid, itemId: first.get(r.grudgeUuid) || r.itemId, itemName: r.itemName, itemTier: r.itemTier, hero: r.currentCharacterId }));
}

const ownsHero = (c: { userId: string; accountId: string | null }, userId: string, accountId: string) => c.userId === userId || c.accountId === accountId;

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
    const heroes = (await storage.getCharactersForAuth(userId, undefined, user.grudgeId)).filter((c) => !onlyHero || c.id === onlyHero);
    const worn = heroes.map((c) => Object.entries(c.equipment || {}).flatMap(([slot, itemId]) => {
      const name = portableSlot(slot);
      return name && typeof itemId === "string" && itemId ? [{ hero: c.id, slot: name, itemId, rec: null as Record_ | null }] : [];
    }));
    const defs = new Map<string, typeof items.$inferSelect>();
    if (has("equipment")) {
      const all = worn.flat(), ids = Array.from(new Set(all.map((w) => w.itemId)));
      if (ids.length) for (const d of await db.select().from(items).where(inArray(items.id, ids))) defs.set(d.id, d);
      // One record backs one worn item on the whole account. Records worn by that hero go first, then unworn ones.
      const free = await liveRecords(account.id);
      for (const mine of [true, false]) for (const w of all) {
        if (w.rec) continue;
        const at = free.findIndex((r) => r.itemId === w.itemId && (mine ? r.hero === w.hero : !r.hero));
        if (at >= 0) w.rec = free.splice(at, 1)[0];
      }
    }
    out.characters = heroes.map((c, i) => ({
      id: c.id,
      ...(has("characters") ? { code: c.grudgeCode || null, name: c.name, era: c.gameEra, race: c.raceId, class: c.classId, level: c.level, active: c.activeForEra, guildId: c.guildId || null, avatar: c.avatarUrl || null, look: c.model3d || null } : {}),
      ...(has("equipment") ? { equipment: worn[i].map(({ slot, itemId, rec }) => {
        const d = defs.get(itemId);
        return { slot, itemId, uuid: rec?.uuid || null, name: d?.name || rec?.itemName || itemId, kind: d?.type || null, subKind: d?.subType || null, tier: tierOf(rec?.itemTier ?? null) ?? d?.tier ?? null, rarity: d?.rarity || null, stats: d?.stats || null };
      }) } : {}),
    }));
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
      const account = await storage.getOrCreateAccountForUser(userId);
      if (characterId) {
        const c = await storage.getCharacter(characterId);
        if (!c || !ownsHero(c, userId, account.id)) return res.status(403).json({ error: "Character does not belong to your account" });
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
      // A game that sends its own name is only given passes that were made for it.
      const pass = readPass(typeof req.body === "string" ? req.body.trim() : req.body?.pass, jwtVerifyCandidates(), cleanGame(req.body?.game));
      if (!pass) return res.status(401).json({ error: "Pass is not valid or has run out" });
      const view = await buildPassport(pass.userId, pass.scopes, pass.characterId);
      return view ? res.json({ game: pass.game, ...view }) : res.status(404).json({ error: "Account not found" });
    } catch (e) {
      console.error("[passport/view]", e);
      return res.status(500).json({ error: "Failed to load passport" });
    }
  });
}
