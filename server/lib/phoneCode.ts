/**
 * Codes by text message, sent and checked by Twilio Verify. Twilio keeps the codes, so a restart here loses none of them,
 * wrong tries run out on their side too, and no phone number has to be bought or registered for texting.
 * Settings: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_VERIFY_SERVICE_SID. https://www.twilio.com/docs/verify/api
 */
import { ProofError } from "./providerProof";

type Env = Record<string, string | undefined>;
type Fetcher = typeof fetch;

function settings(env: Env) {
  const [account, token, service] = [env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN, env.TWILIO_VERIFY_SERVICE_SID].map((v) => v?.trim() || "");
  return /^AC[0-9a-f]{32}$/i.test(account) && token && /^VA[0-9a-f]{32}$/i.test(service) ? { account, token, service } : null;
}

export const phoneReady = (env: Env = process.env) => !!settings(env);

/** One spelling for one number (E.164), so "+1 (555) 123-4567" and "0015551234567" open the same account. */
export function normalizePhone(raw: unknown): string {
  const phone = typeof raw === "string" && raw.length <= 40 ? raw.replace(/[\s().\-\u00a0]/g, "").replace(/^00/, "+") : "";
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new ProofError("Start with + and your country code, like +1 555 123 4567.", 400);
  return phone;
}

async function ask(path: string, body: Record<string, string>, env: Env, get: Fetcher) {
  const s = settings(env);
  if (!s) throw new ProofError("Phone sign-in isn't set up here yet. Use another way to sign in.", 501);
  const res = await get(`https://verify.twilio.com/v2/Services/${s.service}/${path}`, {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${s.account}:${s.token}`).toString("base64")}` },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  }).catch(() => null);
  if (!res || res.status >= 500) throw new ProofError("Text messages aren't working right now. Try again, or use another way to sign in.", 503);
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null };
}

export async function sendPhoneCode(phone: string, env: Env = process.env, get: Fetcher = fetch): Promise<void> {
  const r = await ask("Verifications", { To: phone, Channel: "sms" }, env, get);
  if (r.status === 429) throw new ProofError("Too many codes were sent to this number. Try again in 10 minutes.", 429);
  if (r.status === 400) throw new ProofError("That number can't get our texts. Check it, or use another way to sign in.", 400);
  if (r.status >= 300) {
    console.error(`[Auth/Phone] Twilio answered ${r.status}, code ${Number(r.body?.code) || "none"}`); // never the number
    throw new ProofError("Text messages aren't working right now. Use another way to sign in.", 503);
  }
}

/** Passes only when Twilio says this code belongs to this number. Each code works once. */
export async function checkPhoneCode(phone: string, code: unknown, env: Env = process.env, get: Fetcher = fetch): Promise<void> {
  const typed = typeof code === "string" ? code.replace(/\s/g, "") : "";
  if (!/^\d{4,10}$/.test(typed)) throw new ProofError("Enter the code from the text message.", 400);
  const r = await ask("VerificationCheck", { To: phone, Code: typed }, env, get);
  if (r.status === 404 || r.status === 429) throw new ProofError("That code has run out. Ask for a new one.");
  if (r.status >= 300) throw new ProofError("Text messages aren't working right now. Use another way to sign in.", 503);
  if (r.body?.status !== "approved" || r.body?.to !== phone) throw new ProofError("That isn't the code we sent. Check it and try again.");
}
