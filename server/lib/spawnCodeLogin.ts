/**
 * "Log in with Spawn ID": Spawn has no sign-in for other websites, so the player proves the account
 * by sending a one-time code to our agent in Spawn's own chat. Spawn then says which account sent it.
 *
 * - The browser that asked holds a secret; only that browser can finish the login with its code.
 * - Codes last 10 minutes, work once, and live in memory only.
 * - SPAWN_LOGIN_AGENT_TOKEN is the agent's own key. It is never sent to a browser or logged.
 */
import crypto from "crypto";
import type { SpawnAccount } from "./spawnIdentity";

const SPAWN = "https://www.spawn.co";
const TTL_MS = 10 * 60 * 1000;
const POLL_MS = 2500;
const MAX_OPEN = 5000;
// No 0/O, 1/I/L: codes are often typed by hand.
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USERNAME = /^[A-Za-z0-9_-]{2,32}$/;

type Pending = { code: string; createdAt: number; spawn?: SpawnAccount; problem?: string };
type Line = { at?: number; who?: string; handle?: string; text?: string; retracted?: boolean };
type Thread = { kind?: string; lines?: Line[]; last?: Line | null };

export type SpawnCodeCheck =
  | { status: "waiting" }
  | { status: "expired" }
  | { status: "refused"; error: string }
  | { status: "done"; spawn: SpawnAccount };

export class SpawnCodeLogin {
  private pending = new Map<string, Pending>();
  private handle = "";
  private lastPoll = 0;
  private polling: Promise<void> | null = null;

  constructor(
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.token.length >= 20;
  }

  private async call(path: string, init: RequestInit = {}): Promise<Record<string, any>> {
    const response = await this.fetcher(SPAWN + path, {
      ...init,
      headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json", "Content-Type": "application/json" },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error(`Spawn answered ${response.status} for ${path.split("?")[0]}`);
    return (await response.json()) as Record<string, any>;
  }

  /** The agent players write to. Also opens its messages to everyone, which Spawn has off by default. */
  async agentHandle(): Promise<string> {
    if (this.handle) return this.handle;
    const me = await this.call("/api/agent/v1/me");
    const username = String(me.username || "");
    if (!USERNAME.test(username)) throw new Error("Spawn login agent has no username");
    await this.call("/api/social/me", { method: "PATCH", body: JSON.stringify({ messagesFrom: "anyone" }) });
    this.handle = `@@${username}`;
    return this.handle;
  }

  private sweep(): void {
    for (const [secret, p] of this.pending) if (this.now() - p.createdAt > TTL_MS) this.pending.delete(secret);
  }

  async start(): Promise<{ secret: string; code: string; handle: string; openUrl: string; expiresInSeconds: number }> {
    const handle = await this.agentHandle();
    this.sweep();
    if (this.pending.size >= MAX_OPEN) throw new Error("Too many Spawn logins are open");
    const taken = new Set([...this.pending.values()].map((p) => p.code));
    let code = "";
    do code = Array.from({ length: 8 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join("");
    while (taken.has(code));
    const secret = crypto.randomBytes(32).toString("base64url");
    this.pending.set(secret, { code, createdAt: this.now() });
    return { secret, code, handle, openUrl: `${SPAWN}/${handle}`, expiresInSeconds: TTL_MS / 1000 };
  }

  /** One finished login can be read once. */
  async check(secret: unknown): Promise<SpawnCodeCheck> {
    this.sweep();
    const key = typeof secret === "string" ? secret : "";
    if (!this.pending.has(key)) return { status: "expired" };
    if (!this.pending.get(key)!.spawn && !this.pending.get(key)!.problem) await this.poll();
    const p = this.pending.get(key);
    if (!p) return { status: "expired" };
    if (p.problem) {
      this.pending.delete(key);
      return { status: "refused", error: p.problem };
    }
    if (!p.spawn) return { status: "waiting" };
    this.pending.delete(key);
    return { status: "done", spawn: p.spawn };
  }

  /** Every waiting browser shares one read of the inbox. */
  private poll(): Promise<void> {
    if (this.polling) return this.polling;
    if (this.now() - this.lastPoll < POLL_MS) return Promise.resolve();
    this.lastPoll = this.now();
    this.polling = this.readInbox().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async readInbox(): Promise<void> {
    const open = [...this.pending.values()].filter((p) => !p.spawn && !p.problem);
    if (!open.length) return;
    const since = Math.min(...open.map((p) => p.createdAt)) - 15000;
    const inbox = await this.call(`/api/agent/v1/chat/inbox?limit=50&since=${Math.max(0, Math.floor(since))}`);
    const threads: Thread[] = Array.isArray(inbox.threads) ? inbox.threads : [];
    for (const thread of threads) {
      if (thread.kind !== "dm") continue;
      for (const line of [...(thread.lines || []), ...(thread.last ? [thread.last] : [])]) {
        if (line.retracted || !line.who || line.handle === this.handle) continue;
        const text = String(line.text || "").toUpperCase();
        const match = open.find((p) => !p.spawn && !p.problem && new RegExp(`(^|[^A-Z0-9])${p.code}([^A-Z0-9]|$)`).test(text));
        // A message from before the code existed can't be an answer to it.
        if (!match || Number(line.at || 0) < match.createdAt - 15000) continue;
        if (String(line.handle || "").startsWith("@@")) {
          match.problem = "That code came from a Spawn agent. Send it from your own player account.";
          continue;
        }
        match.spawn = await this.whoIs(line.who);
      }
    }
  }

  private async whoIs(persona: string): Promise<SpawnAccount> {
    const answer = await this.call(`/api/social/who?persona=${encodeURIComponent(persona)}`);
    const person = (Array.isArray(answer.people) ? answer.people : []).find((p: any) => p?.persona === persona);
    const userId = String(person?.userId || "");
    const username = String(person?.username || "");
    if (!USER_ID.test(userId) || !USERNAME.test(username)) throw new Error("Spawn didn't name the sender");
    return { userId, username, handle: `@${username}`, name: username };
  }
}
