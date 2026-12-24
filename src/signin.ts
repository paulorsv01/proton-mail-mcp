// Sign-in through an OpenID Connect provider. Only the account in OWNER_ID gets
// a session, and nothing of the provider is kept: its answer is read once.
import { seal, unseal } from "./seal";

const SESSION = "__Host-owner";
const ATTEMPT = "__Host-signin";
const SESSION_MS = 30 * 24 * 3600_000;
const ATTEMPT_MS = 10 * 60_000;

/** Register <origin of MCP_RESOURCE> + this path with the provider. */
export const SIGN_IN_PATH = "/auth/callback";

/** Why someone was not signed in, for the page they see. */
export class SignInError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Provider = { issuer: string; authorization_endpoint: string; token_endpoint: string };
type Attempt = { state: string; nonce: string; verifier: string; next: string };
type Claims = { iss?: string; sub?: string; aud?: string | string[]; exp?: number; nonce?: string };

const encode = (bytes: Uint8Array) => bytes.toBase64({ alphabet: "base64url", omitPadding: true });
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const callback = (env: Env) => new URL(SIGN_IN_PATH, env.MCP_RESOURCE).href;

const readCookie = (request: Request, name: string) =>
  new RegExp(`(?:^|; )${name}=([^;]+)`).exec(request.headers.get("Cookie") ?? "")?.[1] ?? "";
// Lax, because the browser arrives from the provider's site.
const cookie = (name: string, value: string, ms: number) =>
  `${name}=${value}; Path=/; Max-Age=${ms / 1000}; Secure; HttpOnly; SameSite=Lax`;

/** The session names the account, so another OWNER_ID signs every browser out. */
export async function signedIn(request: Request, env: Env): Promise<boolean> {
  return !!env.OWNER_ID && (await unseal("owner", readCookie(request, SESSION))) === env.OWNER_ID;
}

/** The `Set-Cookie` value of a new session. */
export const startSession = async (env: Env) => cookie(SESSION, await seal("owner", env.OWNER_ID, SESSION_MS), SESSION_MS);

const known = new Map<string, Provider>();

async function provider(env: Env, fetcher: typeof fetch): Promise<Provider> {
  const cached = known.get(env.OIDC_ISSUER);
  if (cached) return cached;
  const answer = await fetcher(`${env.OIDC_ISSUER}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) });
  const found = (await answer.json()) as Provider;
  if (found.issuer !== env.OIDC_ISSUER) throw new Error(`the provider calls itself ${found.issuer}`);
  known.set(env.OIDC_ISSUER, found);
  return found;
}

const unreachable = (error: unknown) => {
  console.error("sign-in", error);
  return new SignInError(502, "The sign-in server did not answer as expected. Try again.");
};

/** Sends the browser to the provider, and back to this page once it is signed in. */
export async function askToSignIn(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  if (request.method !== "GET") throw new SignInError(403, "Your session expired. Open the page again.");
  const { pathname, search } = new URL(request.url);
  const attempt: Attempt = { state: random(), nonce: random(), verifier: random(), next: pathname + search };
  const found = await provider(env, fetcher).catch((error) => {
    throw unreachable(error);
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(attempt.verifier));
  const url = new URL(found.authorization_endpoint);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: env.OIDC_CLIENT_ID,
    redirect_uri: callback(env),
    scope: "openid",
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge: encode(new Uint8Array(digest)),
    code_challenge_method: "S256",
  })) {
    url.searchParams.set(key, value);
  }
  const headers = { Location: url.href, "Set-Cookie": cookie(ATTEMPT, await seal("signin", attempt, ATTEMPT_MS), ATTEMPT_MS), "Cache-Control": "no-store" };
  return new Response(null, { status: 302, headers });
}

/** Takes the provider's answer at SIGN_IN_PATH. */
export async function finishSignIn(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const attempt = await unseal<Attempt>("signin", readCookie(request, ATTEMPT));
  // Without this, someone else's link could finish a sign-in this browser never started.
  if (!attempt || attempt.state !== query.get("state")) throw new SignInError(400, "That sign-in expired. Try again.");
  const code = query.get("code");
  if (!code) throw new SignInError(403, "The sign-in was cancelled.");
  const account = await accountId(env, code, attempt, fetcher).catch((error) => {
    throw unreachable(error);
  });
  if (!env.OWNER_ID || account !== env.OWNER_ID) {
    throw new SignInError(403, `This account has no access here. Its id is ${account}, and this server's OWNER_ID is another.`);
  }
  // Joined to this origin as text, so a path like //evil.example stays a path.
  const headers = new Headers({ Location: new URL(callback(env)).origin + attempt.next, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", await startSession(env));
  headers.append("Set-Cookie", cookie(ATTEMPT, "", 0));
  return new Response(null, { status: 303, headers });
}

async function accountId(env: Env, code: string, attempt: Attempt, fetcher: typeof fetch): Promise<string> {
  const { token_endpoint } = await provider(env, fetcher);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: env.OIDC_CLIENT_ID,
    redirect_uri: callback(env),
    code,
    code_verifier: attempt.verifier,
  });
  if (env.OIDC_CLIENT_SECRET) body.set("client_secret", env.OIDC_CLIENT_SECRET);
  const answer = await fetcher(token_endpoint, { method: "POST", body, signal: AbortSignal.timeout(10_000) });
  const { id_token, error } = (await answer.json()) as { id_token?: string; error?: string };
  if (!id_token) throw new Error(error ?? `no ID token, status ${answer.status}`);
  // It comes straight from the provider over TLS, which stands in for checking
  // its signature (OpenID Connect Core 3.1.3.7, point 6).
  const payload = Uint8Array.fromBase64(id_token.split(".")[1] ?? "", { alphabet: "base64url" });
  const claims = JSON.parse(new TextDecoder().decode(payload)) as Claims;
  if (claims.iss !== env.OIDC_ISSUER) throw new Error("the ID token has another issuer");
  if (![claims.aud].flat().includes(env.OIDC_CLIENT_ID)) throw new Error("the ID token is for another client");
  if (claims.nonce !== attempt.nonce) throw new Error("the ID token answers another sign-in");
  if (!claims.exp || claims.exp * 1000 < Date.now()) throw new Error("the ID token expired");
  if (!claims.sub) throw new Error("the ID token names nobody");
  return claims.sub;
}
