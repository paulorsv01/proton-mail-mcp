// Set as secrets, so `wrangler types` does not know them.
interface Env {
  SESSION_SECRET: string;
  OIDC_CLIENT_SECRET?: string;
}
declare namespace Cloudflare {
  interface Env {
    SESSION_SECRET: string;
    OIDC_CLIENT_SECRET?: string;
  }
}

// In workerd, but not yet in the TypeScript library.
interface Uint8Array {
  toBase64(options?: { alphabet?: "base64" | "base64url"; omitPadding?: boolean }): string;
}
interface Uint8ArrayConstructor {
  fromBase64(text: string, options?: { alphabet?: "base64" | "base64url" }): Uint8Array<ArrayBuffer>;
}
