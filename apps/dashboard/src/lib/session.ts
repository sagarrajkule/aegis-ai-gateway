/** Stateless signed session cookie (HMAC-SHA256 via Web Crypto, so it works in middleware). */
export const SESSION_COOKIE = "aegis_session";
export const SESSION_TTL_SECONDS = 12 * 60 * 60;

const enc = new TextEncoder();

function secret(): string {
  const s = process.env.DASHBOARD_SESSION_SECRET;
  if (!s || s.length < 32) throw new Error("DASHBOARD_SESSION_SECRET must be set (min 32 chars)");
  return s;
}

async function hmac(data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function createSession(): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  return `${exp}.${await hmac(`v1.${exp}`)}`;
}

export async function verifySession(token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const [exp, sig] = token.split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return constantTimeEqual(sig, await hmac(`v1.${exp}`));
}

export async function passwordMatches(input: string): Promise<boolean> {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected) return false;
  // Compare digests so timing does not leak the password length.
  const [a, b] = await Promise.all([hmac(`pw.${input}`), hmac(`pw.${expected}`)]);
  return constantTimeEqual(a, b);
}
