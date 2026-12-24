import { env } from "cloudflare:workers";
import { finishSignIn } from "../src/signin";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).toBase64({ alphabet: "base64url", omitPadding: true });

/** An OpenID Connect provider that signs in the account `sub`, unless `claims` says otherwise. */
export function fakeProvider(sub: string, claims: Record<string, unknown> = {}) {
  const sent: URLSearchParams[] = [];
  let nonce: string | null = null;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    if (pathname === "/.well-known/openid-configuration") {
      return Response.json({ issuer: env.OIDC_ISSUER, authorization_endpoint: `${env.OIDC_ISSUER}/authorize`, token_endpoint: `${env.OIDC_ISSUER}/token` });
    }
    sent.push(new URLSearchParams(String(init?.body)));
    const exp = Math.floor(Date.now() / 1000) + 60;
    return Response.json({ id_token: `e30.${encode({ iss: env.OIDC_ISSUER, aud: env.OIDC_CLIENT_ID, sub, nonce, exp, ...claims })}.x` });
  }) as typeof fetch;

  /** Comes back from the provider after `asked`, the redirect that sent the browser there. */
  const comeBack = (asked: Response, Cookie = cookies(asked)) => {
    const target = new URL(asked.headers.get("Location")!);
    nonce = target.searchParams.get("nonce");
    const back = `${target.searchParams.get("redirect_uri")}?${new URLSearchParams({ code: "c", state: target.searchParams.get("state")! })}`;
    return finishSignIn(new Request(back, { headers: { Cookie } }), env, fetcher);
  };
  return { fetcher, sent, comeBack };
}

export const cookies = (response: Response) => response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
