import { describe, expect, it } from "vitest";
import { checkPhoneCode, normalizePhone, phoneReady, sendPhoneCode } from "./lib/phoneCode";
import { ProofError } from "./lib/providerProof";

const env = { TWILIO_ACCOUNT_SID: `AC${"1".repeat(32)}`, TWILIO_AUTH_TOKEN: "secret", TWILIO_VERIFY_SERVICE_SID: `VA${"2".repeat(32)}` };
const TO = "+15551234567";
type Call = { url: string; to: string | null; code: string | null };
/** Twilio, answering what it is told and noting what it was asked. */
const twilio = (status: number, body: unknown, calls: Call[] = []) =>
  (async (url: string, init?: RequestInit) => {
    const sent = init?.body as URLSearchParams;
    calls.push({ url, to: sent.get("To"), code: sent.get("Code") });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;

describe("phone numbers", () => {
  it("gives one spelling to one number", () => {
    for (const same of ["+1 (555) 123-4567", "0015551234567", " +1.555.123.4567 "]) expect(normalizePhone(same)).toBe(TO);
  });
  it("refuses what isn't an international number", () => {
    for (const bad of ["5551234567", "+0123456789", "+1555", "+1555123456789012", "+1555abc4567", "", null, { a: 1 }, ["+15551234567"]]) {
      expect(() => normalizePhone(bad)).toThrow(ProofError);
    }
  });
});

describe("phone codes", () => {
  it("is off until every setting is there", async () => {
    expect(phoneReady(env)).toBe(true);
    for (const k of Object.keys(env)) {
      const missing = { ...env, [k]: "" };
      expect(phoneReady(missing)).toBe(false);
      await expect(checkPhoneCode(TO, "123456", missing, twilio(200, { status: "approved", to: TO }))).rejects.toMatchObject({ status: 501 });
    }
  });
  it("sends to Twilio's own address and nowhere else", async () => {
    const calls: Call[] = [];
    await sendPhoneCode(TO, env, twilio(201, { status: "pending" }, calls));
    expect(calls).toEqual([{ url: `https://verify.twilio.com/v2/Services/${env.TWILIO_VERIFY_SERVICE_SID}/Verifications`, to: TO, code: null }]);
    await expect(sendPhoneCode(TO, env, twilio(429, {}))).rejects.toMatchObject({ status: 429 });
    await expect(sendPhoneCode(TO, env, twilio(401, {}))).rejects.toMatchObject({ status: 503 });
  });
  it("lets in only an approved code for that same number", async () => {
    await expect(checkPhoneCode(TO, "123 456", env, twilio(200, { status: "approved", to: TO }))).resolves.toBeUndefined();
    const no = [
      twilio(200, { status: "pending", to: TO }), twilio(200, { status: "approved", to: "+15550000000" }), twilio(200, { valid: true, to: TO }),
      twilio(200, null), twilio(404, { status: "approved", to: TO }), twilio(401, { status: "approved", to: TO }), twilio(500, { status: "approved", to: TO }),
      (async () => { throw new Error("down"); }) as unknown as typeof fetch,
    ];
    for (const t of no) await expect(checkPhoneCode(TO, "123456", env, t)).rejects.toBeInstanceOf(ProofError);
  });
  it("asks Twilio nothing about a code that can't be one", async () => {
    const calls: Call[] = [];
    for (const bad of ["", "12", "abcdef", "1234567890123", undefined, { a: 1 }]) await expect(checkPhoneCode(TO, bad, env, twilio(200, { status: "approved", to: TO }, calls))).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });
});
