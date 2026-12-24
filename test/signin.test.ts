import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { askToSignIn, signedIn } from "../src/signin";
import { cookies, fakeProvider } from "./fake-provider";

const origin = new URL(env.MCP_RESOURCE).origin;
const ask = (path: string, provider = fakeProvider(env.OWNER_ID)) => askToSignIn(new Request(origin + path), env, provider.fetcher);

it("signs the owner in and returns to where they were", async () => {
  const provider = fakeProvider(env.OWNER_ID);
  const asked = await ask("/authorize?client_id=x", provider);
  const target = new URL(asked.headers.get("Location")!);
  expect(target.origin).toBe(env.OIDC_ISSUER);
  expect(target.searchParams.get("redirect_uri")).toBe(`${origin}/auth/callback`);
  const done = await provider.comeBack(asked);
  expect(done.headers.get("Location")).toBe(`${origin}/authorize?client_id=x`);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(provider.sent[0]!.get("code_verifier")!));
  expect(target.searchParams.get("code_challenge")).toBe(new Uint8Array(digest).toBase64({ alphabet: "base64url", omitPadding: true }));
  expect(await signedIn(new Request(origin, { headers: { Cookie: cookies(done) } }), env)).toBe(true);
});

// Catches any account of the provider getting in.
it("refuses another account and shows its id", async () => {
  await expect(fakeProvider("43").comeBack(await ask("/"))).rejects.toMatchObject({ status: 403, message: expect.stringContaining("43") });
});

// Catches a forged link finishing a sign-in this browser never started.
it("refuses an answer that this browser did not ask for", async () => {
  const [mine, theirs] = [await ask("/"), await ask("/")];
  const provider = fakeProvider(env.OWNER_ID);
  await expect(provider.comeBack(theirs, cookies(mine))).rejects.toMatchObject({ status: 400 });
  await expect(provider.comeBack(mine, "")).rejects.toMatchObject({ status: 400 });
});

// Catches a token made for another service, or for an older sign-in, being accepted.
it.each<Record<string, unknown>>([{ aud: "other" }, { iss: "https://evil.example" }, { nonce: "old" }, { exp: 1 }, { sub: undefined }])(
  "refuses an ID token with %o",
  async (claims) => {
    await expect(fakeProvider(env.OWNER_ID, claims).comeBack(await ask("/"))).rejects.toMatchObject({ status: 502 });
  },
);

// Catches the sign-in being used to send the owner to another site.
it("stays on this site afterwards", async () => {
  const done = await fakeProvider(env.OWNER_ID).comeBack(await ask("//evil.example/x"));
  expect(new URL(done.headers.get("Location")!).origin).toBe(origin);
});

it("does not take a forged session", async () => {
  expect(await signedIn(new Request(origin, { headers: { Cookie: "__Host-owner=forged" } }), env)).toBe(false);
  expect(await signedIn(new Request(origin, { headers: { Cookie: cookies(await ask("/")).replace("signin", "owner") } }), env)).toBe(false);
});
