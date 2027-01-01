import { describe, expect, it } from "vitest";
import { SpawnCodeLogin } from "./lib/spawnCodeLogin";

const ALICE = { persona: "actor:pa_alice", userId: "11111111-1111-4111-8111-111111111111", username: "alice" };
const BOB = { persona: "actor:pa_bob", userId: "22222222-2222-4222-8222-222222222222", username: "bob" };

function spawn() {
  let clock = 1_800_000_000_000;
  const lines: any[] = [];
  const calls: string[] = [];
  let down = false;
  const fetcher = (async (url: string, init: any) => {
    calls.push(`${init?.method || "GET"} ${new URL(url).pathname}`);
    if (down) return new Response("{}", { status: 503 });
    const path = new URL(url).pathname;
    const body =
      path === "/api/agent/v1/me" ? { username: "grudge_id" }
      : path === "/api/agent/v1/chat/inbox" ? { threads: lines.map((l) => ({ kind: l.kind || "dm", lines: [l], last: l })) }
      : path === "/api/social/who" ? { people: [ALICE, BOB].filter((p) => p.persona === new URL(url).searchParams.get("persona")) }
      : { ok: true };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const login = new SpawnCodeLogin("x".repeat(40), fetcher, () => clock);
  return {
    login, calls,
    say: (who: any, text: string, extra = {}) => lines.push({ who: who.persona, handle: `@${who.username}`, text, at: clock, ...extra }),
    wait: (ms: number) => { clock += ms; },
    fail: (v: boolean) => { down = v; },
  };
}

describe("Spawn ID login by one-time code", () => {
  it("is off without an agent token", () => {
    expect(new SpawnCodeLogin("").enabled).toBe(false);
  });

  it("logs in the account that sent the code, once", async () => {
    const s = spawn();
    const a = await s.login.start();
    expect(a.handle).toBe("@@grudge_id");
    expect(s.calls).toContain("PATCH /api/social/me");
    expect(await s.login.check(a.secret)).toEqual({ status: "waiting" });
    s.wait(3000);
    s.say(ALICE, `grudge login ${a.code.toLowerCase()}`);
    const done = await s.login.check(a.secret);
    expect(done).toMatchObject({ status: "done", spawn: { userId: ALICE.userId, username: "alice" } });
    expect(await s.login.check(a.secret)).toEqual({ status: "expired" });
  });

  it("keeps two people's logins apart", async () => {
    const s = spawn();
    const a = await s.login.start();
    const b = await s.login.start();
    s.say(BOB, b.code);
    expect(await s.login.check(a.secret)).toEqual({ status: "waiting" });
    expect(await s.login.check(b.secret)).toMatchObject({ status: "done", spawn: { username: "bob" } });
  });

  it("needs the browser's secret, not just the code", async () => {
    const s = spawn();
    const a = await s.login.start();
    s.say(ALICE, a.code);
    for (const wrong of [a.code, "", undefined, null, 7, {}]) expect(await s.login.check(wrong)).toEqual({ status: "expired" });
  });

  it("ignores old, withdrawn, partial and group messages", async () => {
    const s = spawn();
    const a = await s.login.start();
    s.say(ALICE, a.code, { at: 1 });
    s.say(ALICE, a.code, { retracted: true });
    s.say(ALICE, a.code + "X");
    s.say(ALICE, a.code, { kind: "group" });
    expect(await s.login.check(a.secret)).toEqual({ status: "waiting" });
  });

  it("refuses a code sent by an agent", async () => {
    const s = spawn();
    const a = await s.login.start();
    s.say(BOB, a.code, { handle: "@@bob" });
    expect((await s.login.check(a.secret)).status).toBe("refused");
  });

  it("expires after ten minutes", async () => {
    const s = spawn();
    const a = await s.login.start();
    s.wait(10 * 60 * 1000 + 1);
    s.say(ALICE, a.code);
    expect(await s.login.check(a.secret)).toEqual({ status: "expired" });
  });

  it("never logs anyone in when Spawn is down", async () => {
    const s = spawn();
    const a = await s.login.start();
    s.say(ALICE, a.code);
    s.fail(true);
    await expect(s.login.check(a.secret)).rejects.toThrow();
    s.fail(false);
    s.wait(3000);
    expect((await s.login.check(a.secret)).status).toBe("done");
  });
});
