// The two AES-GCM formats the session uses, ported from proton-cli v5.6.0.

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function aesKey(raw: Uint8Array, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  if (raw.byteLength !== 32) throw new Error("AES key must be 32 bytes.");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [usage]);
}

// The fork payload sealed by the approving device: AES-256-GCM with a
// 16-byte nonce ahead of the ciphertext, no additional data, JSON inside
// (internal/account/fork/fork.go).
export async function openForkPayload(key: Uint8Array, sealed: string): Promise<string> {
  if (!sealed) return "";
  const raw = fromBase64(sealed);
  if (raw.byteLength < 16) throw new Error("Fork payload is too short.");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: raw.subarray(0, 16) },
    await aesKey(key, "decrypt"),
    raw.subarray(16),
  );
  const payload = JSON.parse(new TextDecoder().decode(plain)) as { keyPassword?: unknown };
  return typeof payload.keyPassword === "string" ? payload.keyPassword : "";
}

// The code the Proton app scans: version 0, the user code, the one-time key
// and the client ID the new session is listed under.
export function forkCode(userCode: string, key: Uint8Array, clientId: string): string {
  return ["0", userCode, toBase64(key), clientId].join(":");
}

const LOCAL_KEY_AAD = new TextEncoder().encode("proton-cli.session-key");

// The key password wrapped with the client key Proton keeps for this session
// (internal/account/localkey): a 12-byte IV ahead of the ciphertext. Revoking
// the session makes the stored blob useless.
export async function wrapKeyPassword(keyPassword: string, clientKey: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: LOCAL_KEY_AAD },
    await aesKey(clientKey, "encrypt"),
    new TextEncoder().encode(keyPassword),
  );
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv);
  out.set(new Uint8Array(ct), 12);
  return toBase64(out);
}

export async function unwrapKeyPassword(blob: string, clientKey: Uint8Array): Promise<string> {
  const raw = fromBase64(blob);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: LOCAL_KEY_AAD },
    await aesKey(clientKey, "decrypt"),
    raw.subarray(12),
  );
  return new TextDecoder().decode(plain);
}
