import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ProofError, verifyItchCode } from "./lib/providerProof";

const ask = { code: "one-time", verifier: "v".repeat(64), clientId: "abc", redirectUri: "https://id.grudge-studio.com/api/auth/itch/callback" };
/** itch.io as its docs describe it. Any other address, or a request without the proof, fails the test. */
const itch = (token: [number, unknown], profile: [number, unknown] = [200, {}], sent0 = ask) =>
  (async (url: string, init?: RequestInit) => {
    if (url === "https://api.itch.io/oauth/token") {
      const sent = new URLSearchParams(String(init?.body));
      expect(Object.fromEntries(sent)).toEqual({
        grant_type: "authorization_code", code: sent0.code, code_verifier: sent0.verifier, client_id: sent0.clientId, redirect_uri: sent0.redirectUri,
      });
      return new Response(JSON.stringify(token[1]), { status: token[0] });
    }
    if (url !== "https://api.itch.io/profile") throw new Error(`unexpected address ${url}`);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok");
    return new Response(JSON.stringify(profile[1]), { status: profile[0] });
  }) as unknown as typeof fetch;

describe("itch.io sign-in", () => {
  it("uses the id and name itch.io gives", async () => {
    const got = await verifyItchCode(ask, itch([200, { access_token: "tok" }], [200, { user: { id: 77, username: "pirate", display_name: "Pirate" } }]));
    expect(got).toEqual({ id: "77", username: "pirate", name: "Pirate" });
    const other = { code: "c2", verifier: "w".repeat(50), clientId: "xyz", redirectUri: "https://test.example/cb" };
    await verifyItchCode(other, itch([200, { access_token: "tok" }], [200, { user: { id: 1, username: "a" } }], other));
  });
  it("refuses a used or wrong code, and an answer without a player", async () => {
    await expect(verifyItchCode(ask, itch([400, { error: "invalid_grant" }]))).rejects.toMatchObject({ status: 401 });
    await expect(verifyItchCode(ask, itch([200, {}]))).rejects.toBeInstanceOf(ProofError);
    for (const user of [undefined, {}, { id: "x1", username: "a" }, { id: 5 }]) {
      await expect(verifyItchCode(ask, itch([200, { access_token: "tok" }], [200, { user }]))).rejects.toBeInstanceOf(ProofError);
    }
    for (const code of [undefined, "", ["a"], "c".repeat(3000)]) await expect(verifyItchCode({ ...ask, code }, itch([200, {}]))).rejects.toBeInstanceOf(ProofError);
  });
  it("says so when itch.io is down", async () => {
    await expect(verifyItchCode(ask, itch([502, {}]))).rejects.toMatchObject({ status: 503 });
  });
});

describe("Grudge ID needs no wallet", () => {
  const root = path.resolve(__dirname, "..");
  const read = (f: string) => fs.readFileSync(path.join(root, f), "utf8");
  it("shows no wallet or crypto on any login page", () => {
    for (const f of ["server/templates", "public", "client/public"].flatMap((d) => [`${d}/auth-page.html`, `${d}/grudge-auth-modal.js`])) {
      // Left: the name of the separate wallet app, and old account names that start with "wallet:".
      const left = read(f).replace('wallet: "Wallet",', "").replaceAll("wallet:|", "");
      expect(left.match(/wallet|solana|phantom|solflare|crossmint|siws|web3|gbux/gi), f).toBeNull();
    }
  });
  it("makes an account without asking a crypto service", () => {
    const t = read("server/storage.ts");
    const start = t.indexOf("async getOrCreateAccountForUser(userId: string): Promise<Account> {");
    const body = t.slice(start, t.indexOf("\n  }\n", start));
    expect(body).toContain("values({ userId, grudgeId })");
    expect(body).not.toMatch(/crossmint|nftMintingService|walletAddress/i);
  });
});
