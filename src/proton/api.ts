// A minimal client for the Proton API, following the community proton-cli
// v5.6.0 (internal/proton/client.go). Proton's API is unofficial for third
// parties; the client identifies itself honestly and never as an official app.

export const BASE_URL = "https://mail.proton.me/api";
export const APP_VERSION = "Other";
export const USER_AGENT = "proton-mail-mcp/0.1.0";
const TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export type Tokens = { uid: string; access: string; refresh: string };

export type HumanVerification = { token: string; methods: string[]; webUrl?: string };

export class ProtonError extends Error {
  constructor(
    readonly status: number,
    readonly code: number,
    message: string,
    readonly hv?: HumanVerification,
  ) {
    super(message);
  }

  // A 401 that carries no code of Proton's own is about the token, not about
  // what was asked (client.go tokenRejected).
  get tokenRejected(): boolean {
    return this.status === 401 && (this.code === 0 || this.code === 401);
  }
}

export type RequestOptions = {
  query?: URLSearchParams;
  body?: unknown;
  headers?: Record<string, string>;
  // The refresh call authenticates with the refresh token in its body.
  omitBearer?: boolean;
};

// After a 9001 the owner solves the CAPTCHA on Proton's page; the next request,
// whichever it is, carries the challenge token once (client.go doOnce).
let humanVerification: string | undefined;

export function rememberHumanVerification(token: string): void {
  humanVerification = token;
}

// Proton's success codes: 1000 done, 1001 a response per item, 1002 accepted.
const succeeded = (code: number) => code >= 1000 && code < 2000;

export async function call<T>(
  tokens: Partial<Tokens> | undefined,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const url = new URL(BASE_URL + path);
  if (options.query) url.search = options.query.toString();
  const headers = new Headers({
    Accept: "application/vnd.protonmail.v1+json",
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT,
    "x-pm-appversion": APP_VERSION,
    ...options.headers,
  });
  if (tokens?.uid) headers.set("x-pm-uid", tokens.uid);
  if (tokens?.access && !options.omitBearer) headers.set("Authorization", `Bearer ${tokens.access}`);
  const hvToken = humanVerification;
  humanVerification = undefined;
  if (hvToken) {
    headers.set("x-pm-human-verification-token", hvToken);
    headers.set("x-pm-human-verification-token-type", "captcha");
  }
  const response = await fetch(url, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await readBounded(response);
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new ProtonError(response.status, 0, `Proton answered HTTP ${response.status} without JSON.`);
  }
  const code = typeof json.Code === "number" ? json.Code : 0;
  if (!response.ok || (code !== 0 && !succeeded(code))) {
    const details = json.Details as Record<string, unknown> | undefined;
    const hv = code === 9001 && details
      ? {
          token: String(details.HumanVerificationToken ?? ""),
          methods: Array.isArray(details.HumanVerificationMethods) ? details.HumanVerificationMethods.map(String) : [],
          webUrl: typeof details.WebUrl === "string" ? details.WebUrl : undefined,
        }
      : undefined;
    const message = typeof json.Error === "string" ? json.Error : `HTTP ${response.status}`;
    throw new ProtonError(response.status, code, message, hv);
  }
  return json as T;
}

async function readBounded(response: Response): Promise<string> {
  return new TextDecoder().decode(await readBytes(response, MAX_BODY_BYTES));
}

async function readBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new ProtonError(response.status, 0, "Proton's answer is larger than this server accepts.");
    }
    chunks.push(value);
  }
  return concat(chunks);
}

// Attachment bodies come back as raw OpenPGP data packets, not JSON
// (service/mail/attachments.go). Errors still arrive as JSON.
export async function download(tokens: Tokens, path: string, maxBytes: number): Promise<Uint8Array> {
  const response = await fetch(new URL(BASE_URL + path), {
    headers: {
      "User-Agent": USER_AGENT,
      "x-pm-appversion": APP_VERSION,
      "x-pm-uid": tokens.uid,
      Authorization: `Bearer ${tokens.access}`,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS * 2),
  });
  if (!response.ok) {
    const body = await readBounded(response).catch(() => "");
    let code = 0;
    let message = `HTTP ${response.status}`;
    try {
      const json = JSON.parse(body) as { Code?: number; Error?: string };
      code = json.Code ?? 0;
      message = json.Error ?? message;
    } catch {
      // Not JSON; keep the status.
    }
    throw new ProtonError(response.status, code, message);
  }
  return readBytes(response, maxBytes);
}

export function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Only a CAPTCHA can be finished this way; codes sent by e-mail or SMS are
// checked by Proton's page and reported to nobody (proton/hv.go, verify.go).
export function verifyUrl(hv: HumanVerification): string | undefined {
  if (!hv.token || !hv.methods.includes("captcha")) return undefined;
  let origin = "https://verify.proton.me";
  try {
    if (hv.webUrl) {
      const web = new URL(hv.webUrl);
      if (web.protocol === "https:" && web.hostname.endsWith(".proton.me")) origin = web.origin;
    }
  } catch {
    // Keep the default origin.
  }
  return `${origin}/?${new URLSearchParams({ methods: "captcha", token: hv.token })}`;
}

// Proton IDs are base64url with "=" padding and go into paths as they are,
// the way the CLI sends them. Anything else is refused rather than escaped.
export function id(value: string): string {
  if (!/^[A-Za-z0-9_=-]{1,200}$/.test(value)) throw new Error("Identificador da Proton inválido.");
  return value;
}

export async function anonymousSession(): Promise<Tokens> {
  const r = await call<{ UID: string; AccessToken: string; RefreshToken: string }>(undefined, "POST", "/auth/v4/sessions", {
    body: {},
    headers: { "x-enforce-unauthsession": "true" },
  });
  return { uid: r.UID, access: r.AccessToken, refresh: r.RefreshToken };
}

export async function refresh(tokens: Tokens): Promise<Tokens> {
  const r = await call<{ AccessToken: string; RefreshToken: string }>(tokens, "POST", "/auth/v4/refresh", {
    omitBearer: true,
    body: {
      GrantType: "refresh_token",
      RedirectURI: "https://protonmail.ch",
      RefreshToken: tokens.refresh,
      ResponseType: "token",
      State: crypto.randomUUID(),
      UID: tokens.uid,
    },
  });
  return { uid: tokens.uid, access: r.AccessToken, refresh: r.RefreshToken };
}

export async function revoke(tokens: Tokens): Promise<void> {
  await call(tokens, "DELETE", "/core/v4/auth");
}
