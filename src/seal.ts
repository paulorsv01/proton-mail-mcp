// Signed, expiring values, so the Worker keeps no sign-in state of its own.
import { env } from "cloudflare:workers";

/** What a value is for. One made for a purpose never opens for another. */
export type Purpose = "owner" | "signin" | "form";

const encoder = new TextEncoder();
const encode = (bytes: Uint8Array) => bytes.toBase64({ alphabet: "base64url", omitPadding: true });
const decode = (text: string) => Uint8Array.fromBase64(text, { alphabet: "base64url" });

function key(): Promise<CryptoKey> {
  // Without it, anyone could sign.
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new Error("SESSION_SECRET must have 32 characters or more");
  return crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

const signed = (purpose: Purpose, payload: string) => encoder.encode(`${purpose}.${payload}`);

export async function seal(purpose: Purpose, data: unknown, ttlMs: number): Promise<string> {
  const payload = encode(encoder.encode(JSON.stringify({ data, exp: Date.now() + ttlMs })));
  const signature = await crypto.subtle.sign("HMAC", await key(), signed(purpose, payload));
  return `${payload}.${encode(new Uint8Array(signature))}`;
}

/** The sealed data, or undefined when it is forged, expired or for something else. */
export async function unseal<T>(purpose: Purpose, token: string): Promise<T | undefined> {
  const [payload = "", signature = ""] = token.split(".");
  const secret = await key();
  try {
    if (!(await crypto.subtle.verify("HMAC", secret, decode(signature), signed(purpose, payload)))) return undefined;
    const { data, exp } = JSON.parse(new TextDecoder().decode(decode(payload))) as { data: T; exp: number };
    return exp > Date.now() ? data : undefined;
  } catch {
    return undefined;
  }
}
