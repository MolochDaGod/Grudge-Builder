import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { cleanGame, cleanScopes, readPass, signPass } from "./lib/gamePass";

const S = "a-test-secret-that-is-long-enough-0001";
const pass = { userId: "u1", game: "@racalvin/grudge-warlords", scopes: cleanScopes(["equipment", "characters"]), characterId: "c1" };

describe("Grudge pass", () => {
  it("gives back what was signed", () => {
    expect(readPass(signPass(pass, S), [S])).toEqual(pass);
    expect(readPass(signPass(pass, S), ["another", S], pass.game)).toEqual(pass);
  });
  it("is refused for another game, another secret, or once changed", () => {
    const t = signPass(pass, S);
    expect(readPass(t, [S], "other-game")).toBeNull();
    expect(readPass(t, ["wrong"])).toBeNull();
    expect(readPass(t.slice(0, -4) + "AAAA", [S])).toBeNull();
    expect(readPass("", [S])).toBeNull();
    expect(readPass(t, [""])).toBeNull();
  });
  it("is never a login, and a login is never a pass", () => {
    expect(() => jwt.verify(signPass(pass, S), S)).toThrow();
    expect(readPass(jwt.sign({ userId: "u1", sub: "u1", scp: ["bag"] }, S, { issuer: "grudge-pass", expiresIn: 60 }), [S])).toBeNull();
  });
  it("keeps known scopes and plain game names only", () => {
    expect(cleanScopes("bag profile admin bag")).toEqual(["profile", "bag"]);
    expect(cleanScopes({ bag: true })).toEqual([]);
    expect(cleanGame(" @Racalvin/Grudge-Warlords ")).toBe("@racalvin/grudge-warlords");
    for (const bad of ["", "<b>", "https://x.y/", "a b", 5, null]) expect(cleanGame(bad)).toBe("");
  });
});
