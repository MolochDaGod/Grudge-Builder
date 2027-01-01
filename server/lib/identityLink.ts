/**
 * Single-account identity resolution — providers LINK onto one users.grudge_id.
 *
 * Production `users` has extra columns (discord_id, puter_user_id, …) beyond
 * shared/schema.ts. Use pool.query for those so we never invent a second account
 * when email or provider id already maps to a human.
 *
 * Law: docs/CANONICAL_IDENTITY.md
 */
import { pool, db } from "../db";
import { users } from "@shared/schema";
import { eq } from "drizzle-orm";
import crypto from "node:crypto";

export type IdentityUser = {
  id: string;
  username: string;
  password: string;
  grudgeId: string | null;
  email: string | null;
  discord_id?: string | null;
  discord_username?: string | null;
  discord_email?: string | null;
  puter_user_id?: string | null;
  puter_username?: string | null;
  puter_email?: string | null;
  spawn_user_id?: string | null;
  spawn_username?: string | null;
  google_id?: string | null;
  itch_id?: string | null;
  phone_number?: string | null;
  auth_method?: string | null;
  display_name?: string | null;
  is_admin?: boolean | null;
};

function generateGrudgeId(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `GRUDGE_${ts}${rand}`.slice(0, 20);
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, derived) => {
      if (err) reject(err);
      resolve(`${salt}:${derived.toString("hex")}`);
    });
  });
}

function mapRow(r: Record<string, unknown>): IdentityUser {
  return {
    id: String(r.id),
    username: String(r.username),
    password: String(r.password ?? ""),
    grudgeId: (r.grudge_id as string | null) ?? (r.grudgeId as string | null) ?? null,
    email: (r.email as string | null) ?? null,
    discord_id: (r.discord_id as string | null) ?? null,
    discord_username: (r.discord_username as string | null) ?? null,
    discord_email: (r.discord_email as string | null) ?? null,
    puter_user_id: (r.puter_user_id as string | null) ?? null,
    puter_username: (r.puter_username as string | null) ?? null,
    puter_email: (r.puter_email as string | null) ?? null,
    spawn_user_id: (r.spawn_user_id as string | null) ?? null,
    spawn_username: (r.spawn_username as string | null) ?? null,
    google_id: (r.google_id as string | null) ?? null,
    itch_id: (r.itch_id as string | null) ?? null,
    phone_number: (r.phone_number as string | null) ?? null,
    auth_method: (r.auth_method as string | null) ?? null,
    display_name: (r.display_name as string | null) ?? null,
    is_admin: Boolean(r.is_admin),
  };
}

async function q<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  if (!pool) throw new Error("DATABASE_URL required for identity link");
  const res = await pool.query(text, params);
  return res.rows as T[];
}

/** What others may see of a login that has no chosen name yet: "discord:123" shows 123, and a phone login shows nothing of itself. */
export function publicName(username: string): string {
  if (/^phone:/i.test(username)) return "Player";
  return username.includes(":") ? username.split(":").slice(1).join(":") : username;
}

/** Full user row including production link columns. */
export async function fetchIdentityUserById(id: string): Promise<IdentityUser | null> {
  // Every column: mapRow takes what it knows, so a newer way to sign in can't break the older ones.
  const rows = await q(`SELECT * FROM users WHERE id = $1 LIMIT 1`, [id]);
  return rows[0] ? mapRow(rows[0]) : null;
}

/**
 * Finds the account a confirmed email belongs to. `users.email` counts only once a provider has confirmed it: a typed-in
 * address proves nothing, so an account that merely claims it must never receive the real owner's sign-in.
 */
export async function findUserByEmail(email: string): Promise<IdentityUser | null> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  const rows = await q(
    `SELECT id, username, password, grudge_id, email,
            discord_id, discord_username, discord_email,
            puter_user_id, puter_username, puter_email,
            auth_method, display_name, is_admin
     FROM users
     WHERE (lower(email) = $1 AND email_verified_at IS NOT NULL)
        OR (lower(discord_email) = $1 AND discord_verified)
        OR (lower(puter_email) = $1 AND puter_email_verified)
     ORDER BY
       CASE WHEN grudge_id LIKE 'GRUDGE_%' THEN 0 ELSE 1 END,
       CASE WHEN lower(username) IN ('grudachain','molochdadev') THEN 0 ELSE 1 END,
       id
     LIMIT 1`,
    [normalized],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

export async function findUserByDiscordId(discordId: string): Promise<IdentityUser | null> {
  const key = `discord:${discordId}`;
  const rows = await q(
    `SELECT id, username, password, grudge_id, email,
            discord_id, discord_username, discord_email,
            puter_user_id, puter_username, puter_email,
            auth_method, display_name, is_admin
     FROM users
     WHERE discord_id = $1 OR username = $2
     LIMIT 1`,
    [discordId, key],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

export async function findUserByPuterId(puterId: string): Promise<IdentityUser | null> {
  const key = `puter:${puterId}`;
  const rows = await q(
    `SELECT id, username, password, grudge_id, email,
            discord_id, discord_username, discord_email,
            puter_user_id, puter_username, puter_email,
            auth_method, display_name, is_admin
     FROM users
     WHERE puter_user_id = $1 OR username = $2
     LIMIT 1`,
    [puterId, key],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

/** An address the player typed in. It stays unconfirmed until a provider vouches for it. */
export async function setTypedEmail(userId: string, email: string): Promise<void> {
  await q(
    `UPDATE users SET
       email_verified_at = CASE WHEN lower(email) = $2 THEN email_verified_at END,
       email = $2
     WHERE id = $1`,
    [userId, email.trim().toLowerCase()],
  );
}

/** `email` must be one the provider itself confirmed: it is what later joins accounts together. */
export async function stampDiscordLink(
  userId: string,
  discord: { id: string; username?: string | null; email?: string | null },
): Promise<void> {
  const email = discord.email?.trim().toLowerCase() || null;
  await q(
    `UPDATE users SET
       discord_id = $2,
       discord_username = $3,
       discord_email = COALESCE($4, discord_email),
       discord_verified = COALESCE(discord_verified, false) OR $4::text IS NOT NULL,
       email = COALESCE(email, $4),
       email_verified_at = CASE WHEN $4::text IS NOT NULL AND (email IS NULL OR lower(email) = $4)
                                THEN COALESCE(email_verified_at, NOW()) ELSE email_verified_at END,
       auth_method = COALESCE(auth_method, 'discord'),
       last_login_at = NOW()
     WHERE id = $1`,
    [userId, discord.id, discord.username ?? null, email],
  );
}

/** `email` must be one the provider itself confirmed: it is what later joins accounts together. */
export async function stampPuterLink(
  userId: string,
  puter: { id: string; username?: string | null; email?: string | null },
): Promise<void> {
  const email = puter.email?.trim().toLowerCase() || null;
  await q(
    `UPDATE users SET
       puter_user_id = $2,
       puter_username = $3,
       puter_email = COALESCE($4, puter_email),
       puter_email_verified = COALESCE(puter_email_verified, false) OR $4::text IS NOT NULL,
       puter_linked_at = COALESCE(puter_linked_at, NOW()),
       email = COALESCE(email, $4),
       email_verified_at = CASE WHEN $4::text IS NOT NULL AND (email IS NULL OR lower(email) = $4)
                                THEN COALESCE(email_verified_at, NOW()) ELSE email_verified_at END,
       auth_method = COALESCE(auth_method, 'puter'),
       last_login_at = NOW()
     WHERE id = $1`,
    [userId, puter.id, puter.username ?? null, email],
  );
}

/**
 * Resolve Discord OAuth to a single Grudge user:
 * 1) existing discord_id / username discord:*
 * 2) email match (canonical single-account)
 * 3) create new only if no match
 */
export async function resolveDiscordGrudgeAccount(discord: {
  id: string;
  username?: string | null;
  global_name?: string | null;
  email?: string | null;
}): Promise<{ user: IdentityUser; isNew: boolean; mergedByEmail: boolean }> {
  let mergedByEmail = false;
  let isNew = false;

  let user = await findUserByDiscordId(discord.id);

  if (!user && discord.email) {
    user = await findUserByEmail(discord.email);
    if (user) mergedByEmail = true;
  }

  if (!user) {
    isNew = true;
    const grudgeId = generateGrudgeId();
    const dummyPw = await hashPassword(crypto.randomBytes(32).toString("hex"));
    const discordKey = `discord:${discord.id}`;
    const email = discord.email?.trim().toLowerCase() || null;
    const [created] = await db
      .insert(users)
      .values({
        username: discordKey,
        password: dummyPw,
        grudgeId,
        email,
      })
      .onConflictDoNothing()
      .returning();
    user = created
      ? {
          id: created.id,
          username: created.username,
          password: created.password,
          grudgeId: created.grudgeId,
          email: created.email,
        }
      : (await findUserByDiscordId(discord.id));
    if (!user) throw new Error("Failed to create Discord-linked Grudge account");
  }

  await stampDiscordLink(user.id, {
    id: discord.id,
    username: discord.global_name || discord.username || null,
    email: discord.email,
  });

  const refreshed = await fetchIdentityUserById(user.id);
  if (!refreshed) throw new Error("Discord user vanished after stamp");
  return { user: refreshed, isNew, mergedByEmail };
}

/**
 * Resolve Puter identity to a single Grudge user (same rules as Discord).
 */
export async function resolvePuterIdentity(opts: {
  puterId: string;
  puterUsername?: string | null;
  email?: string | null;
}): Promise<{ user: IdentityUser; isNew: boolean; mergedByEmail: boolean }> {
  let mergedByEmail = false;
  let isNew = false;

  let user = await findUserByPuterId(opts.puterId);

  if (!user && opts.email) {
    user = await findUserByEmail(opts.email);
    if (user) mergedByEmail = true;
  }

  if (!user) {
    isNew = true;
    const grudgeId = generateGrudgeId();
    const dummyPw = await hashPassword(crypto.randomBytes(32).toString("hex"));
    const puterKey = `puter:${opts.puterId}`;
    const email = opts.email?.trim().toLowerCase() || null;
    const [created] = await db
      .insert(users)
      .values({
        username: puterKey,
        password: dummyPw,
        grudgeId,
        email,
      })
      .onConflictDoNothing()
      .returning();
    user = created
      ? {
          id: created.id,
          username: created.username,
          password: created.password,
          grudgeId: created.grudgeId,
          email: created.email,
        }
      : (await findUserByPuterId(opts.puterId));
    if (!user) throw new Error("Failed to create Puter-linked Grudge account");
  }

  await stampPuterLink(user.id, {
    id: opts.puterId,
    username: opts.puterUsername ?? null,
    email: opts.email,
  });

  const refreshed = await fetchIdentityUserById(user.id);
  if (!refreshed) throw new Error("Puter user vanished after stamp");
  return { user: refreshed, isNew, mergedByEmail };
}

let spawnColumnsReady: Promise<void> | null = null;

/** Idempotent. Same columns as migrations/045_users_spawn_identity.sql. */
export function ensureSpawnIdentityColumns(): Promise<void> {
  if (!spawnColumnsReady) {
    spawnColumnsReady = (async () => {
      await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS spawn_user_id TEXT`);
      await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS spawn_username TEXT`);
      await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS spawn_linked_at TIMESTAMPTZ`);
      await q(
        `CREATE UNIQUE INDEX IF NOT EXISTS users_spawn_user_id_uidx
         ON users (spawn_user_id) WHERE spawn_user_id IS NOT NULL`,
      );
    })().catch((err) => {
      spawnColumnsReady = null;
      throw err;
    });
  }
  return spawnColumnsReady;
}

const SPAWN_USER_SELECT = `id, username, password, grudge_id, email,
            discord_id, discord_username, discord_email,
            puter_user_id, puter_username, puter_email,
            spawn_user_id, spawn_username,
            auth_method, display_name, is_admin`;

export async function findUserBySpawnId(spawnUserId: string): Promise<IdentityUser | null> {
  const key = `spawn:${spawnUserId}`;
  const rows = await q(
    `SELECT ${SPAWN_USER_SELECT}
     FROM users
     WHERE spawn_user_id = $1 OR username = $2
     LIMIT 1`,
    [spawnUserId, key],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

export async function readSpawnLink(
  userId: string,
): Promise<{ spawnUserId: string | null; spawnUsername: string | null } | null> {
  try {
    const rows = await q(
      `SELECT spawn_user_id, spawn_username FROM users WHERE id = $1 LIMIT 1`,
      [userId],
    );
    if (!rows[0]) return null;
    return {
      spawnUserId: (rows[0].spawn_user_id as string | null) ?? null,
      spawnUsername: (rows[0].spawn_username as string | null) ?? null,
    };
  } catch {
    return null;
  }
}

export class SpawnLinkConflict extends Error {
  constructor() {
    super("spawn_already_linked");
  }
}

export async function stampSpawnLink(
  userId: string,
  spawn: { userId: string; username: string; name?: string | null },
): Promise<void> {
  await q(
    `UPDATE users SET
       spawn_user_id = $2,
       spawn_username = $3,
       display_name = COALESCE(display_name, $4),
       auth_method = COALESCE(auth_method, 'spawn'),
       spawn_linked_at = COALESCE(spawn_linked_at, NOW()),
       last_login_at = NOW()
     WHERE id = $1`,
    [userId, spawn.userId, spawn.username, spawn.name ?? spawn.username],
  );
}

/**
 * Spawn account → one Grudge user.
 * 1) existing spawn_user_id / username spawn:<uuid>
 * 2) else create. Spawn has no email, so it never merges by email.
 */
export async function resolveSpawnGrudgeAccount(spawn: {
  userId: string;
  username: string;
  name?: string | null;
}): Promise<{ user: IdentityUser; isNew: boolean }> {
  await ensureSpawnIdentityColumns();
  let isNew = false;
  let user = await findUserBySpawnId(spawn.userId);

  if (!user) {
    isNew = true;
    const grudgeId = generateGrudgeId();
    const dummyPw = await hashPassword(crypto.randomBytes(32).toString("hex"));
    const spawnKey = `spawn:${spawn.userId}`;
    const [created] = await db
      .insert(users)
      .values({
        username: spawnKey,
        password: dummyPw,
        grudgeId,
      })
      .onConflictDoNothing()
      .returning();
    user = created
      ? {
          id: created.id,
          username: created.username,
          password: created.password,
          grudgeId: created.grudgeId,
          email: created.email,
        }
      : await findUserBySpawnId(spawn.userId);
    if (!user) throw new Error("Failed to create Spawn-linked Grudge account");
  }

  await stampSpawnLink(user.id, spawn);
  const refreshed = await findUserBySpawnId(spawn.userId);
  if (!refreshed) throw new Error("Spawn user vanished after stamp");
  return { user: refreshed, isNew };
}

/**
 * Attach a verified Spawn player to an existing Grudge login.
 * Refuses when that Spawn id already belongs to a different user.
 */
export async function linkSpawnToGrudgeUser(
  grudgeUserId: string,
  spawn: { userId: string; username: string; name?: string | null },
): Promise<IdentityUser> {
  await ensureSpawnIdentityColumns();
  const existing = await findUserBySpawnId(spawn.userId);
  if (existing && existing.id !== grudgeUserId) throw new SpawnLinkConflict();
  await stampSpawnLink(grudgeUserId, spawn);
  const refreshed = await findUserBySpawnId(spawn.userId);
  if (!refreshed) throw new Error("Spawn link did not stick");
  return refreshed;
}

/**
 * Resolve Telegram Login Widget → one Grudge user via telegram_links (+ username telegram:id).
 * Caller must ensureAccount(user.id) then stampTelegramLink(...).
 */
export async function resolveTelegramGrudgeAccount(tg: {
  id: string;
  username?: string | null;
  first_name?: string | null;
  last_name?: string | null;
}): Promise<{ user: IdentityUser; isNew: boolean }> {
  const telegramUserId = String(tg.id || "").trim();
  if (!telegramUserId) throw new Error("Telegram id required");

  const linkRows = await q<{ account_id: string }>(
    `SELECT account_id FROM telegram_links WHERE telegram_user_id = $1 LIMIT 1`,
    [telegramUserId],
  );
  if (linkRows[0]?.account_id) {
    const accRows = await q<{ user_id: string }>(
      `SELECT user_id FROM accounts WHERE id = $1 LIMIT 1`,
      [linkRows[0].account_id],
    );
    if (accRows[0]?.user_id) {
      const user = await fetchIdentityUserById(String(accRows[0].user_id));
      if (user) return { user, isNew: false };
    }
  }

  const byName = await q(
    `SELECT id, username, password, grudge_id, email,
            discord_id, discord_username, discord_email,
            puter_user_id, puter_username, puter_email,
            auth_method, display_name, is_admin
     FROM users WHERE username = $1 LIMIT 1`,
    [`telegram:${telegramUserId}`],
  );
  let user = byName[0] ? mapRow(byName[0]) : null;
  let isNew = false;

  if (!user) {
    isNew = true;
    const grudgeId = generateGrudgeId();
    const dummyPw = await hashPassword(crypto.randomBytes(32).toString("hex"));
    const [created] = await db
      .insert(users)
      .values({
        username: `telegram:${telegramUserId}`,
        password: dummyPw,
        grudgeId,
        email: null,
      } as any)
      .onConflictDoNothing()
      .returning();
    user = created
      ? {
          id: created.id,
          username: created.username,
          password: created.password,
          grudgeId: created.grudgeId,
          email: created.email,
        }
      : (await q(
          `SELECT id, username, password, grudge_id, email,
                  discord_id, discord_username, discord_email,
                  puter_user_id, puter_username, puter_email,
                  auth_method, display_name, is_admin
           FROM users WHERE username = $1 LIMIT 1`,
          [`telegram:${telegramUserId}`],
        ).then((rows) => (rows[0] ? mapRow(rows[0]) : null)));
    if (!user) throw new Error("Failed to create Telegram-linked Grudge account");
  }

  const refreshed = await fetchIdentityUserById(user.id);
  if (!refreshed) throw new Error("Telegram user vanished after create");
  return { user: refreshed, isNew };
}

/** Upsert telegram_links after ensureAccount. */
export async function stampTelegramLink(
  accountId: string,
  walletAddress: string | null | undefined,
  tg: { id: string; username?: string | null },
): Promise<void> {
  const telegramUserId = String(tg.id || "").trim();
  if (!telegramUserId || !accountId) return;
  await q(
    `INSERT INTO telegram_links (telegram_user_id, account_id, wallet_address, telegram_username, linked_at)
     VALUES ($1, $2, $3, $4, extract(epoch from now()) * 1000)
     ON CONFLICT (telegram_user_id) DO UPDATE SET
       account_id = EXCLUDED.account_id,
       wallet_address = COALESCE(EXCLUDED.wallet_address, telegram_links.wallet_address),
       telegram_username = COALESCE(EXCLUDED.telegram_username, telegram_links.telegram_username),
       linked_at = EXCLUDED.linked_at`,
    [
      telegramUserId,
      accountId,
      walletAddress || `tg_${telegramUserId}`,
      tg.username || null,
    ],
  );
}

/** That sign-in already opens another Grudge account, so it can't be connected to this one. */
export class LinkConflict extends Error {}

const IDENTITY_COLUMNS = `id, username, password, grudge_id, email,
            discord_id, discord_username, discord_email,
            puter_user_id, puter_username, puter_email,
            auth_method, display_name, is_admin`;

async function findUserByGoogleId(googleId: string): Promise<IdentityUser | null> {
  const rows = await q(`SELECT ${IDENTITY_COLUMNS} FROM users WHERE google_id = $1 OR username = $2 LIMIT 1`, [googleId, `google:${googleId}`]);
  return rows[0] ? mapRow(rows[0]) : null;
}

/** `email` must be one Google itself confirmed. */
export async function stampGoogleLink(userId: string, google: { id: string; email?: string | null }): Promise<void> {
  const owner = await findUserByGoogleId(google.id);
  // The same rule that sign-in uses: a known Google id, else a confirmed email.
  const opens = owner || (google.email ? await findUserByEmail(google.email) : null);
  if (opens && opens.id !== userId) throw new LinkConflict("This Google account already opens a different Grudge account.");
  await q(
    `UPDATE users SET
       google_id = $2,
       email = COALESCE(email, $3),
       email_verified_at = CASE WHEN $3::text IS NOT NULL AND (email IS NULL OR lower(email) = $3)
                                THEN COALESCE(email_verified_at, NOW()) ELSE email_verified_at END,
       last_login_at = NOW()
     WHERE id = $1`,
    [userId, google.id, google.email || null],
  );
}

/** Same rules as Discord and Puter: known Google id, else a confirmed email, else a new account. */
export async function resolveGoogleIdentity(google: {
  id: string;
  name?: string | null;
  email?: string | null;
}): Promise<{ user: IdentityUser; isNew: boolean }> {
  let user = (await findUserByGoogleId(google.id)) || (google.email ? await findUserByEmail(google.email) : null);
  const isNew = !user;
  if (!user) {
    const password = await hashPassword(crypto.randomBytes(32).toString("hex"));
    await db
      .insert(users)
      .values({ username: `google:${google.id}`, password, grudgeId: generateGrudgeId(), email: google.email || null })
      .onConflictDoNothing();
    await markMadeBy("google", `google:${google.id}`);
    user = await findUserByGoogleId(google.id);
    if (!user) throw new Error("Failed to create Google-linked Grudge account");
  }
  await stampGoogleLink(user.id, google);
  return { user, isNew };
}

/** The password of a new account is random and nobody knows it, so the account page must not offer it after a username is picked. */
async function markMadeBy(method: string, username: string): Promise<void> {
  await q(`UPDATE users SET auth_method = $1 WHERE username = $2 AND auth_method IS NULL`, [method, username]);
}

async function findUserByItchId(itchId: string): Promise<IdentityUser | null> {
  const rows = await q(`SELECT ${IDENTITY_COLUMNS} FROM users WHERE itch_id = $1 OR username = $2 ORDER BY (itch_id = $1) DESC NULLS LAST LIMIT 1`, [
    itchId,
    `itch:${itchId}`,
  ]);
  return rows[0] ? mapRow(rows[0]) : null;
}

/** itch.io gives no email, so the itch.io id is the only thing that can match an account. */
export async function stampItchLink(userId: string, itch: { id: string; username: string }): Promise<void> {
  const taken = new LinkConflict("This itch.io account already opens a different Grudge account.");
  const owner = await findUserByItchId(itch.id);
  if (owner && owner.id !== userId) throw taken;
  const saved = await q(
    `UPDATE users SET itch_id = $2, itch_username = $3, last_login_at = NOW()
     WHERE id = $1 AND (itch_id IS NULL OR itch_id = $2) RETURNING id`,
    [userId, itch.id, itch.username],
  ).catch((e) => {
    throw e?.code === "23505" ? taken : e; // two people connecting the same itch.io account at once
  });
  if (!saved.length) throw new LinkConflict("This Grudge account already has another itch.io account.");
}

/** Known itch.io id, else a new account. */
export async function resolveItchIdentity(itch: { id: string; username: string }): Promise<{ user: IdentityUser; isNew: boolean }> {
  let user = await findUserByItchId(itch.id);
  const isNew = !user;
  if (!user) {
    const password = await hashPassword(crypto.randomBytes(32).toString("hex"));
    await db.insert(users).values({ username: `itch:${itch.id}`, password, grudgeId: generateGrudgeId() }).onConflictDoNothing();
    await markMadeBy("itch", `itch:${itch.id}`);
    user = await findUserByItchId(itch.id);
    if (!user) throw new Error("Failed to create itch.io-linked Grudge account");
  }
  await stampItchLink(user.id, itch);
  return { user, isNew };
}

/** Connects Telegram to an account that is already signed in. */
export async function linkTelegramToUser(userId: string, tg: { id: string; username?: string | null }): Promise<void> {
  const [taken] = await q<{ user_id: string }>(
    `SELECT a.user_id FROM telegram_links t JOIN accounts a ON a.id = t.account_id WHERE t.telegram_user_id = $1
     UNION SELECT id FROM users WHERE username IN ($2, $3) LIMIT 1`,
    [tg.id, `telegram:${tg.id}`, `puter:telegram:${tg.id}`],
  );
  if (taken && taken.user_id !== userId) throw new LinkConflict("This Telegram account already opens a different Grudge account.");
  const [account] = await q<{ id: string; wallet_address: string | null }>(`SELECT id, wallet_address FROM accounts WHERE user_id = $1 LIMIT 1`, [userId]);
  if (!account) throw new Error("No account row");
  // The check above gives the clear answer; this condition settles two people connecting the same Telegram at once.
  const saved = await q(
    `INSERT INTO telegram_links (telegram_user_id, account_id, wallet_address, telegram_username, linked_at)
     VALUES ($1, $2, $3, $4, extract(epoch from now()) * 1000)
     ON CONFLICT (telegram_user_id) DO UPDATE SET telegram_username = COALESCE(EXCLUDED.telegram_username, telegram_links.telegram_username)
       WHERE telegram_links.account_id = EXCLUDED.account_id
     RETURNING account_id`,
    [tg.id, account.id, account.wallet_address || `tg_${tg.id}`, tg.username || null],
  );
  if (!saved.length) throw new LinkConflict("This Telegram account already opens a different Grudge account.");
}

let phoneIndex: Promise<unknown> | null = null;
/** One number, one account. Made once; the column is only ever written here, after Twilio confirmed the code. */
const readyForPhones = () =>
  (phoneIndex ??= q(`CREATE UNIQUE INDEX IF NOT EXISTS users_phone_number_uidx ON users (phone_number) WHERE phone_number IS NOT NULL`).catch((e) => {
    phoneIndex = null;
    throw e;
  }));

async function findUserByPhone(phone: string): Promise<IdentityUser | null> {
  const rows = await q(`SELECT ${IDENTITY_COLUMNS} FROM users WHERE phone_number = $1`, [phone]);
  return rows[0] ? mapRow(rows[0]) : null;
}

/** `phone` must be one whose code was just confirmed. */
export async function stampPhoneLink(userId: string, phone: string): Promise<void> {
  await readyForPhones();
  const taken = new LinkConflict("This phone number already opens a different Grudge account.");
  const owner = await findUserByPhone(phone);
  if (owner && owner.id !== userId) throw taken;
  await q(`UPDATE users SET phone_number = $2, last_login_at = NOW() WHERE id = $1`, [userId, phone]).catch((e) => {
    throw e?.code === "23505" ? taken : e; // two people connecting the same number at once
  });
}

/** Known number, else a new account. The number is never part of the username, because usernames can be seen by others. */
export async function resolvePhoneIdentity(phone: string): Promise<{ user: IdentityUser; isNew: boolean }> {
  await readyForPhones();
  let user = await findUserByPhone(phone);
  const isNew = !user;
  if (!user) {
    await q(
      `INSERT INTO users (username, password, grudge_id, phone_number, auth_method) VALUES ($1, $2, $3, $4, 'phone')
       ON CONFLICT (phone_number) WHERE phone_number IS NOT NULL DO NOTHING`,
      [`phone:${crypto.randomUUID()}`, await hashPassword(crypto.randomBytes(32).toString("hex")), generateGrudgeId(), phone],
    );
    user = await findUserByPhone(phone);
    if (!user) throw new Error("Failed to create phone-linked Grudge account");
  }
  await q(`UPDATE users SET last_login_at = NOW() WHERE id = $1`, [user.id]);
  return { user, isNew };
}

/** Remembers that this account really has a password its owner knows. */
export async function markHasPassword(userId: string): Promise<void> {
  await q(`UPDATE users SET has_password = true WHERE id = $1 AND has_password IS NOT TRUE`, [userId]);
}

/** Every way this person can sign in, from the columns that sign-in itself uses. */
export async function readConnections(userId: string) {
  const [u] = await q(
    `SELECT username, email, email_verified_at, discord_id, discord_username, puter_user_id, puter_username, google_id,
            itch_id, itch_username, phone_number, has_password, auth_method FROM users WHERE id = $1`,
    [userId],
  );
  const [tg] = await q(
    `SELECT t.telegram_username FROM telegram_links t JOIN accounts a ON a.id = t.account_id WHERE a.user_id = $1 LIMIT 1`,
    [userId],
  );
  const name = String(u?.username || "");
  const is = (prefix: string) => name.startsWith(`${prefix}:`);
  return {
    // People who came in another way can pick a username without ever setting a password.
    password: u?.has_password === true || (!u?.auth_method && !!name && !/^(puter|wallet|discord|phone|google|github|spawn|telegram|itch):|^(guest|puter)_/i.test(name)),
    emailConfirmed: !!u?.email_verified_at,
    google: !!u?.google_id || is("google"),
    discord: !!u?.discord_id || is("discord"),
    discordName: (u?.discord_username as string) || null,
    puter: !!u?.puter_user_id || is("puter"),
    puterName: (u?.puter_username as string) || null,
    telegram: !!tg || is("telegram"),
    telegramName: (tg?.telegram_username as string) || null,
    phone: !!u?.phone_number,
    /** The last digits only: enough to recognise it. */
    phoneEnd: String(u?.phone_number || "").slice(-4) || null,
    itch: !!u?.itch_id || is("itch"),
    itchName: (u?.itch_username as string) || null,
  };
}

/** Providers visible on an identity row (for /me). */
export function listLinkedProviders(user: IdentityUser): string[] {
  const p = new Set<string>();
  if (user.discord_id || user.username?.startsWith("discord:")) p.add("discord");
  if (user.puter_user_id || user.username?.startsWith("puter:")) p.add("puter");
  if (user.spawn_user_id || user.username?.startsWith("spawn:")) p.add("spawn");
  if (user.username?.startsWith("telegram:")) p.add("telegram");
  if (user.google_id || user.username?.startsWith("google:")) p.add("google");
  if (user.itch_id || user.username?.startsWith("itch:")) p.add("itch");
  if (user.phone_number || user.username?.startsWith("phone:")) p.add("phone");
  if (user.username?.startsWith("wallet:")) p.add("phantom");
  if (user.email) p.add("email");
  if (p.size === 0) p.add("grudge");
  return [...p];
}

/** Map IdentityUser into drizzle users shape for existing auth response builders. */
export function asSchemaUser(user: IdentityUser): typeof users.$inferSelect {
  return {
    id: user.id,
    username: user.username,
    password: user.password,
    grudgeId: user.grudgeId,
    email: user.email,
  };
}
