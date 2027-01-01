import { generateKeyPairSync } from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it } from "vitest";
import { CANONICAL_MASTER_EMAILS } from "../shared/fleet/adminAllowlist";
import { ProofError, forgetTelegramKeys, verifyPuterToken, verifyTelegramIdToken } from "./lib/providerProof";
import { ROLE_VERSION, isAdminClaims, isReservedEmail, isReservedName, proofFor, roleForProof } from "./lib/verifiedRole";

const TOKEN = "a-puter-token-that-is-long-enough";
/** Answers only the request we expect, so a wrong address or a missing token fails the test. */
const answer = (status: number, body: unknown) =>
  (async (url: string, init?: RequestInit) => {
    if (url === "https://api.puter.com/whoami") {
      if (new Headers(init?.headers).get("Authorization") !== `Bearer ${TOKEN}`) throw new Error("token not sent");
    } else if (url !== "https://oauth.telegram.org/.well-known/jwks.json") throw new Error(`unexpected address ${url}`);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;

describe("Puter sign-in", () => {
  it("uses what Puter says, and only a confirmed email", async () => {
    const who = { uuid: "u1", username: "alice", email: "Alice@Mail.com", email_confirmed: 1, app_name: "app-1" };
    expect(await verifyPuterToken(TOKEN, answer(200, who))).toEqual({ id: "u1", username: "alice", email: "alice@mail.com", app: "app-1" });
    expect((await verifyPuterToken(TOKEN, answer(200, { ...who, email_confirmed: 0 }))).email).toBeNull();
  });
  it("refuses a missing, rejected or nameless token", async () => {
    for (const bad of [undefined, "", "short", { a: 1 }, `has space ${TOKEN}`]) {
      await expect(verifyPuterToken(bad, answer(200, { uuid: "u1", username: "a" }))).rejects.toBeInstanceOf(ProofError);
    }
    await expect(verifyPuterToken(TOKEN, answer(401, {}))).rejects.toMatchObject({ status: 401 });
    await expect(verifyPuterToken(TOKEN, answer(200, { uuid: "u1" }))).rejects.toMatchObject({ status: 401 });
    await expect(verifyPuterToken(TOKEN, answer(500, {}))).rejects.toMatchObject({ status: 503 });
  });
});

describe("Telegram sign-in", () => {
  const good = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keys = answer(200, { keys: [{ ...good.publicKey.export({ format: "jwk" }), kid: "k1" }] });
  const make = (o: Partial<{ key: typeof good.privateKey; aud: string; iss: string; exp: number }> = {}) =>
    jwt.sign({ id: 42, preferred_username: "tina" }, o.key ?? good.privateKey, {
      algorithm: "RS256", keyid: "k1", issuer: o.iss ?? "https://oauth.telegram.org", audience: o.aud ?? "8680051064", expiresIn: o.exp ?? 600,
    });
  beforeEach(forgetTelegramKeys);
  it("accepts a token Telegram signed", async () => {
    expect(await verifyTelegramIdToken(make(), keys)).toEqual({ id: "42", username: "tina", name: null });
  });
  it("refuses any other signature, audience, issuer or age", async () => {
    const unsigned = make().split(".").slice(0, 2).join(".");
    const none = jwt.sign({ id: 42, iss: "https://oauth.telegram.org", aud: "8680051064" }, "", { algorithm: "none", keyid: "k1", expiresIn: 600 } as jwt.SignOptions);
    for (const bad of [make({ key: other.privateKey }), make({ aud: "1" }), make({ iss: "https://evil.example" }), make({ exp: -600 }), `${unsigned}.AAAA`, `${unsigned}.`, none, "", undefined]) {
      await expect(verifyTelegramIdToken(bad, keys)).rejects.toBeInstanceOf(ProofError);
    }
  });
});

describe("studio rights", () => {
  it("come only from a confirmed name or email on the list", () => {
    expect(proofFor({ puterUsername: "MolochDaDev" })).toBe("puter:molochdadev");
    expect(proofFor({ puterUsername: "someone", email: "x@y.z" })).toBeNull();
    expect(roleForProof(proofFor({ puterUsername: "MolochDaDev", email: CANONICAL_MASTER_EMAILS[0] }))).toBe("master");
    expect(roleForProof("puter:molochdadev")).toBe("admin");
    expect(roleForProof("puter:someone")).toBe("player");
    expect(roleForProof("molochdadev")).toBe("player");
    expect(roleForProof(null)).toBe("player");
  });
  it("need a session that carries the proof, whatever else it says", () => {
    const claims = (o: object) => ({ role: "master", isAdmin: true, ...o });
    expect(isAdminClaims(claims({}))).toBe(false);
    expect(isAdminClaims(claims({ rv: 1, sp: "puter:molochdadev" }))).toBe(false);
    expect(isAdminClaims(claims({ rv: ROLE_VERSION }))).toBe(false);
    expect(isAdminClaims(claims({ rv: ROLE_VERSION, sp: "puter:someone" }))).toBe(false);
    expect(isAdminClaims({ rv: ROLE_VERSION, sp: "puter:molochdadev" })).toBe(true);
    expect(isAdminClaims(null)).toBe(false);
  });
  it("keep the list's names and emails from being typed in", () => {
    expect(isReservedName(" GrudaChain ")).toBe(true);
    expect(isReservedName("ironjaw")).toBe(false);
    expect(isReservedEmail("player@mail.com")).toBe(false);
    expect(isReservedEmail(undefined)).toBe(false);
  });
});
