import { describe, it, expect, beforeEach, afterEach } from "vitest";
import jwt from "jsonwebtoken";
import { verifyGrudgeJwt, checkIssuerAudience } from "./lib/grudgeJwt";

const SECRET = "test-secret-for-claims-policy";
const ISS = "https://id.grudge-studio.com";

describe("Grudge JWT iss/aud policy (permissive)", () => {
  const saved = process.env.GRUDGE_JWT_REQUIRE_ISS_AUD;
  beforeEach(() => { delete process.env.GRUDGE_JWT_REQUIRE_ISS_AUD; });
  afterEach(() => {
    if (saved === undefined) delete process.env.GRUDGE_JWT_REQUIRE_ISS_AUD;
    else process.env.GRUDGE_JWT_REQUIRE_ISS_AUD = saved;
  });

  it("accepts a live session token with no iss/aud", () => {
    const t = jwt.sign({ userId: "u1", grudgeId: "GRUDGE_1" }, SECRET);
    expect((verifyGrudgeJwt(t, SECRET, { algorithms: ["HS256"] }) as jwt.JwtPayload).userId).toBe("u1");
  });

  it("accepts matching iss and aud", () => {
    const t = jwt.sign({ userId: "u1" }, SECRET, { issuer: ISS, audience: "grudge-studio" });
    expect(verifyGrudgeJwt(t, SECRET)).toBeTruthy();
  });

  it("rejects a foreign issuer", () => {
    const t = jwt.sign({ userId: "u1" }, SECRET, { issuer: "https://evil.example" });
    expect(() => verifyGrudgeJwt(t, SECRET)).toThrow(/issuer mismatch/);
  });

  it("rejects a foreign audience", () => {
    const t = jwt.sign({ userId: "u1" }, SECRET, { audience: "someone-else" });
    expect(() => verifyGrudgeJwt(t, SECRET)).toThrow(/audience mismatch/);
  });

  it("accepts a launch token whose aud is a studio app URL", () => {
    const t = jwt.sign({ type: "launch", userId: "u1", aud: "https://game.grudge-studio.com" }, SECRET);
    expect(verifyGrudgeJwt(t, SECRET)).toBeTruthy();
  });

  it("rejects a launch token whose aud is a non-studio URL", () => {
    const t = jwt.sign({ type: "launch", userId: "u1", aud: "https://evil.example" }, SECRET);
    expect(() => verifyGrudgeJwt(t, SECRET)).toThrow(/audience mismatch/);
  });

  it("does not treat a studio URL aud as valid for non-launch tokens", () => {
    expect(checkIssuerAudience({ aud: "https://game.grudge-studio.com" }).ok).toBe(false);
  });

  it("strict mode requires iss and aud", () => {
    process.env.GRUDGE_JWT_REQUIRE_ISS_AUD = "1";
    const legacy = jwt.sign({ userId: "u1" }, SECRET);
    expect(() => verifyGrudgeJwt(legacy, SECRET)).toThrow(/missing issuer/);
    const full = jwt.sign({ userId: "u1" }, SECRET, { issuer: ISS, audience: "grudge-studio" });
    expect(verifyGrudgeJwt(full, SECRET)).toBeTruthy();
  });

  it("still rejects a bad signature", () => {
    const t = jwt.sign({ userId: "u1" }, "other-secret");
    expect(() => verifyGrudgeJwt(t, SECRET)).toThrow();
  });

  it("still rejects HS384 when HS256 is pinned", () => {
    const t = jwt.sign({ userId: "u1" }, SECRET, { algorithm: "HS384" });
    expect(() => verifyGrudgeJwt(t, SECRET, { algorithms: ["HS256"] })).toThrow();
  });
});
