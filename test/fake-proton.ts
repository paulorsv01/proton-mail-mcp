import {
  createMessage,
  encrypt,
  encryptKey,
  generateKey,
  type PrivateKey,
  type PublicKey,
  readPrivateKey,
  sign,
} from "openpgp";
import { fromBase64, toBase64 } from "../src/proton/sealing";

// A stand-in for the Proton API, built from what proton-cli v5.6.0 sends and
// reads. It only proves the port is consistent with itself; the golden
// vectors in proton.test.ts tie it to Proton's real formats.

export const KEY_PASSWORD = "20ssOkPNuXPd1Q0ROdPTLZ5NpUuCcjO";
export const OWNER = "owner@proton.me";
// Proton IDs are 86 base64url characters and "==".
export const MSG_ID = `${"Qx7mR2kP9vL4wN8z".repeat(5)}aB3dE6==`;
export const THREAD_ID = `${"Tc5hJ1sY0uG7fK2q".repeat(5)}xW9eR4==`;

type Captured = { method: string; path: string; body: unknown };

export type FakeAccount = {
  email: string;
  userKey: PrivateKey;
  addressKey: PrivateKey;
  friendKey: PrivateKey;
  requests: Captured[];
  sent: { draft?: unknown; drafts?: number; packages?: unknown[] };
  forkApproved: boolean;
  forkKey?: Uint8Array;
  expireAccessOnce: boolean;
  breakAddressToken: boolean;
  expireOnRoute?: string;
  handler: (input: Request) => Promise<Response>;
};

const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(status < 300 ? { Code: 1000, ...body } : body), { status, headers: { "Content-Type": "application/json" } });

async function sealFork(key: Uint8Array, keyPassword: string): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]),
    new TextEncoder().encode(JSON.stringify({ type: "default", keyPassword })),
  );
  const out = new Uint8Array(16 + ct.byteLength);
  out.set(nonce);
  out.set(new Uint8Array(ct), 16);
  return toBase64(out);
}

export async function fakeAccount(email = OWNER): Promise<FakeAccount> {
  const user = await generateKey({ userIDs: [{ email: "user@proton.local" }], type: "ecc", format: "object" });
  const address = await generateKey({ userIDs: [{ email }], type: "ecc", format: "object" });
  const friend = await generateKey({ userIDs: [{ email: "friend@proton.me" }], type: "ecc", format: "object" });
  const token = "a3f1c2d4e5b6a7980123456789abcdef0123456789abcdef0123456789abcdef";
  const lockedUser = await encryptKey({ privateKey: user.privateKey, passphrase: KEY_PASSWORD });
  const lockedAddress = await encryptKey({ privateKey: address.privateKey, passphrase: token });
  const tokenMessage = await encrypt({ message: await createMessage({ binary: new TextEncoder().encode(token) }), encryptionKeys: user.publicKey });
  const tokenSignature = await sign({ message: await createMessage({ binary: new TextEncoder().encode(token) }), signingKeys: user.privateKey, detached: true });
  const tokenSignatureOther = await sign({ message: await createMessage({ binary: new TextEncoder().encode("forged") }), signingKeys: user.privateKey, detached: true });

  const userRecord = { ID: "user-1", Name: "owner", Email: email, Keys: [{ ID: "uk", PrivateKey: lockedUser.armor(), Active: 1, Primary: 1 }] };
  const addressRecord = {
    ID: "addr-1", Email: email, DisplayName: "Owner", Status: 1, Send: 1, Receive: 1, Order: 1,
    Keys: [{ ID: "ak", PrivateKey: lockedAddress.armor(), Token: tokenMessage, Signature: tokenSignature, Active: 1, Primary: 1, Flags: 3 }],
  };

  const incoming = async (text: string) => encrypt({ message: await createMessage({ text }), encryptionKeys: address.publicKey });
  const messages: Record<string, Record<string, unknown>> = {
    [MSG_ID]: {
      ID: MSG_ID, ConversationID: THREAD_ID, AddressID: "addr-1", Subject: "Fatura de novembro",
      Sender: { Name: "Loja", Address: "loja@example.com" }, ToList: [{ Name: "", Address: email }], CCList: [{ Address: "friend@proton.me" }],
      ReplyTos: [{ Address: "faturas@example.com" }], Time: 1_795_000_000, Unread: 1, NumAttachments: 0, MIMEType: "text/html",
      Body: await incoming("<p>Olá</p><script>alert(1)</script><p>Segue a fatura.</p>"),
    },
  };

  let localKey = "";
  let tokens = { uid: "uid-owner", access: "access-1", refresh: "refresh-1" };

  const account: FakeAccount = {
    email,
    userKey: user.privateKey,
    addressKey: address.privateKey,
    friendKey: friend.privateKey,
    requests: [],
    sent: {},
    forkApproved: false,
    expireAccessOnce: false,
    breakAddressToken: false,
    handler: async (request) => {
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/api/, "");
      const body = request.method === "GET" || request.method === "DELETE" ? undefined : await request.json().catch(() => undefined);
      account.requests.push({ method: request.method, path: path + url.search, body });
      const bearer = request.headers.get("Authorization");
      const route = `${request.method} ${path}`;

      if (route === "POST /auth/v4/sessions") return reply(200, { UID: "uid-anon", AccessToken: "anon-access", RefreshToken: "anon-refresh" });
      if (route === "GET /auth/v4/sessions/forks") return reply(200, { Selector: "selector-1", UserCode: "8FJ3K2QP" });
      if (route === "GET /auth/v4/sessions/forks/selector-1") {
        if (!account.forkApproved || !account.forkKey) return reply(422, { Code: 2501, Error: "waiting" });
        return reply(200, { UID: tokens.uid, AccessToken: tokens.access, RefreshToken: tokens.refresh, Payload: await sealFork(account.forkKey, KEY_PASSWORD) });
      }
      if (route === "POST /auth/v4/refresh") {
        const b = body as { RefreshToken: string };
        if (b.RefreshToken !== tokens.refresh) return reply(422, { Code: 10013, Error: "invalid refresh" });
        tokens = { uid: tokens.uid, access: `access-${Date.now()}`, refresh: `refresh-${Date.now()}` };
        return reply(200, { AccessToken: tokens.access, RefreshToken: tokens.refresh });
      }
      if (bearer !== `Bearer ${tokens.access}` || (account.expireAccessOnce && route === "GET /mail/v4/messages") || account.expireOnRoute === route) {
        account.expireAccessOnce = false;
        if (account.expireOnRoute === route) account.expireOnRoute = undefined;
        if (bearer === `Bearer ${tokens.access}`) tokens = { ...tokens, access: "expired" };
        return reply(401, { Code: 401, Error: "Invalid access token" });
      }
      if (route === "DELETE /core/v4/auth") return reply(200, {});
      if (route === "GET /core/v4/users") return reply(200, { User: userRecord });
      if (route === "GET /core/v4/addresses") {
        const record = account.breakAddressToken ? { ...addressRecord, Keys: addressRecord.Keys.map((k) => ({ ...k, Signature: tokenSignatureOther })) } : addressRecord;
        return reply(200, { Addresses: [record] });
      }
      if (route === "PUT /auth/v4/sessions/local/key") {
        localKey = (body as { Key: string }).Key;
        return reply(200, {});
      }
      if (route === "GET /auth/v4/sessions/local/key") return reply(200, { ClientKey: localKey });
      if (route === "GET /mail/v4/messages") {
        const list = Object.values(messages).map(({ Body: _, ...meta }) => meta);
        return reply(200, { Total: list.length, Messages: list });
      }
      const message = /^GET \/mail\/v4\/messages\/([^/]+)$/.exec(route);
      if (message && messages[message[1]!]) return reply(200, { Message: messages[message[1]!] });
      if (route === "PUT /mail/v4/messages/label" || route === "PUT /mail/v4/messages/read" || route === "PUT /mail/v4/messages/unread") {
        const ids = (body as { IDs: string[] }).IDs;
        return reply(200, { Code: 1001, Responses: ids.map((ID) => ({ ID, Response: { Code: 1000 } })) });
      }
      if (route === "GET /mail/v4/settings") return reply(200, { MailSettings: { Sign: 0 } });
      if (route === "GET /contacts/v4/contacts/emails") return reply(200, { ContactEmails: [] });
      if (route === "GET /core/v4/keys/all") {
        const target = url.searchParams.get("Email");
        if (target === "friend@proton.me") return reply(200, { Address: { Keys: [{ PublicKey: friend.publicKey.armor(), Flags: 3 }] }, Unverified: { Keys: [] } });
        return reply(422, { Code: 33102, Error: "no keys" });
      }
      if (route === "POST /mail/v4/messages") {
        account.sent.drafts = (account.sent.drafts ?? 0) + 1;
        account.sent.draft = body;
        return reply(200, { Message: { ID: "draft-1" } });
      }
      if (route === "POST /mail/v4/messages/draft-1") {
        account.sent.packages = (body as { Packages: unknown[] }).Packages;
        return reply(200, { Sent: { ID: "draft-1" } });
      }
      return reply(404, { Code: 2501, Error: `fake: no route ${route}` });
    },
  };
  return account;
}

export function forkKeyFrom(code: string): Uint8Array {
  const [, , key] = code.split(":");
  return fromBase64(key!);
}

export async function lockedCopy(armored: string, passphrase: string): Promise<string> {
  const key = await readPrivateKey({ armoredKey: armored });
  return (await encryptKey({ privateKey: key, passphrase })).armor();
}

export type { PublicKey };
