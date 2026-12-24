import {
  createMessage,
  encrypt,
  encryptKey,
  encryptSessionKey,
  generateSessionKey,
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
export const ATT_ID = `${"Ak8sD3fG6hJ9kL2z".repeat(5)}pQ1wE5==`;
export const ATTACHMENT_TEXT = "%PDF-1.4 fatura de teste";
export const THREAD_ID = `${"Tc5hJ1sY0uG7fK2q".repeat(5)}xW9eR4==`;
export const EXISTING_DRAFT_ID = `${"Df2kL9mN4pQ7rS1t".repeat(5)}uV3wX5==`;
export const ALIAS_MSG_ID = `${"Al6bC3dE8fG2hJ5k".repeat(5)}mN9pQ2==`;
export const NEWS_ONECLICK_ID = `${"Ns1cV4bN7mK2jH5g".repeat(5)}fD8sA3==`;
export const NEWS_MAILTO_ID = `${"Nm3xZ6cV9bN2mK5j".repeat(5)}hG8fD1==`;
export const NEWS_LINK_ID = `${"Nl7qW2eR5tY8uI1o".repeat(5)}pA4sD9==`;

type Captured = { method: string; path: string; body: unknown };

export type FakeAccount = {
  email: string;
  userKey: PrivateKey;
  addressKey: PrivateKey;
  aliasKey: PrivateKey;
  friendKey: PrivateKey;
  requests: Captured[];
  sent: { draft?: unknown; updatedDraft?: unknown; drafts?: number; packages?: unknown[]; deliveryTime?: number; sentId?: string };
  unsubscribed: string[];
  forkApproved: boolean;
  forkKey?: Uint8Array;
  expireAccessOnce: boolean;
  breakAddressToken: boolean;
  expireOnRoute?: string;
  failOnRoute?: string;
  // The event stream: deliver() adds a message and the event announcing it.
  eventsFailing: boolean;
  revoked: boolean;
  deliver: (id: string, meta: { subject: string; from: string; labels: string[] }) => void;
  setUnread: (id: string, unread: boolean) => void;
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
  const alias = await generateKey({ userIDs: [{ email: "alias@proton.me" }], type: "ecc", format: "object" });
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

  // A second address, ordered first, so both default-owner and alias-reply are tested.
  const aliasRecord = {
    ID: "addr-0", Email: "alias@proton.me", DisplayName: "Owner Alias", Status: 1, Send: 1, Receive: 1, Order: 0,
    Keys: [{ ID: "alk", PrivateKey: (await encryptKey({ privateKey: alias.privateKey, passphrase: KEY_PASSWORD })).armor(), Active: 1, Primary: 1, Flags: 3 }],
  };

  const incoming = async (text: string, pub: PublicKey = address.publicKey) =>
    encrypt({ message: await createMessage({ text }), encryptionKeys: pub });
  // An attachment the way Proton stores one: a data packet, and key packets
  // for the address key listed on the message.
  const attKey = await generateSessionKey({ encryptionKeys: address.publicKey });
  const attData = (await encrypt({ message: await createMessage({ binary: new TextEncoder().encode(ATTACHMENT_TEXT) }), sessionKey: attKey, format: "binary" })) as Uint8Array;
  const attKeyPackets = (await encryptSessionKey({ ...attKey, encryptionKeys: address.publicKey, format: "binary" })) as Uint8Array;

  const messages: Record<string, Record<string, unknown>> = {
    [MSG_ID]: {
      ID: MSG_ID, ConversationID: THREAD_ID, AddressID: "addr-1", Subject: "Fatura de novembro",
      Sender: { Name: "Loja", Address: "loja@example.com" }, ToList: [{ Name: "", Address: email }], CCList: [{ Address: "friend@proton.me" }],
      ReplyTos: [{ Address: "faturas@example.com" }], Time: 1_795_000_000, Unread: 1, NumAttachments: 1, MIMEType: "text/html", LabelIDs: ["0", "5", "10"],
      Attachments: [{ ID: ATT_ID, Name: "fatura.pdf", MIMEType: "application/pdf", Size: 24, KeyPackets: toBase64(attKeyPackets) }],
      Body: await incoming("<p>Olá</p><script>alert(1)</script><p>Segue a fatura.</p>"),
    },
    [ALIAS_MSG_ID]: {
      ID: ALIAS_MSG_ID, ConversationID: `${ALIAS_MSG_ID}-t`, AddressID: "addr-0", Subject: "Contato pelo alias",
      Sender: { Name: "Cliente", Address: "cliente@example.com" }, ToList: [{ Name: "", Address: "alias@proton.me" }], CCList: [],
      Time: 1_795_000_050, Unread: 1, NumAttachments: 0, MIMEType: "text/plain", LabelIDs: ["0", "5"],
      Body: await incoming("Oi no alias!", alias.publicKey),
    },
    [EXISTING_DRAFT_ID]: {
      ID: EXISTING_DRAFT_ID, ConversationID: `${EXISTING_DRAFT_ID}-t`, AddressID: "addr-1", Subject: "Rascunho antigo",
      Sender: { Name: "Owner", Address: email }, ToList: [{ Name: "", Address: "friend@proton.me" }], CCList: [], BCCList: [],
      Time: 1_795_000_020, Unread: 0, NumAttachments: 1, MIMEType: "text/plain", LabelIDs: ["1", "8", "5"], Flags: 0,
      Attachments: [{ ID: ATT_ID, Name: "fatura.pdf", MIMEType: "application/pdf", Size: 24, KeyPackets: toBase64(attKeyPackets) }],
      Body: await incoming("Texto inicial do rascunho."),
    },
    [NEWS_ONECLICK_ID]: {
      ID: NEWS_ONECLICK_ID, ConversationID: `${NEWS_ONECLICK_ID}-t`, AddressID: "addr-1", Subject: "Newsletter semanal",
      Sender: { Name: "Digest", Address: "news@digest.example" }, ToList: [{ Address: email }], CCList: [],
      Time: 1_795_000_030, Unread: 1, NumAttachments: 0, MIMEType: "text/plain", LabelIDs: ["0", "5"],
      UnsubscribeMethods: { OneClick: "OneClick" },
      Body: await incoming("Novidades da semana."),
    },
    [NEWS_MAILTO_ID]: {
      ID: NEWS_MAILTO_ID, ConversationID: `${NEWS_MAILTO_ID}-t`, AddressID: "addr-0", Subject: "Lista por email",
      Sender: { Name: "Lista", Address: "lista@mail.example" }, ToList: [{ Address: "alias@proton.me" }], CCList: [],
      Time: 1_795_000_040, Unread: 1, NumAttachments: 0, MIMEType: "text/plain", LabelIDs: ["0", "5"],
      UnsubscribeMethods: { Mailto: { ToList: ["leave@mail.example"], Subject: "Leave", Body: "Unsubscribe me" } },
      Body: await incoming("Mensagem da lista.", alias.publicKey),
    },
    [NEWS_LINK_ID]: {
      ID: NEWS_LINK_ID, ConversationID: `${NEWS_LINK_ID}-t`, AddressID: "addr-1", Subject: "Só link",
      Sender: { Name: "WebList", Address: "web@list.example" }, ToList: [{ Address: email }], CCList: [],
      Time: 1_795_000_045, Unread: 1, NumAttachments: 0, MIMEType: "text/plain", LabelIDs: ["0", "5"],
      UnsubscribeMethods: { HttpClient: "https://list.example/unsubscribe?id=123" },
      Body: await incoming("Clique para sair."),
    },
  };

  const contacts = [
    { ID: "c1", Name: "Maria Silva", Email: "maria@example.com", Defaults: 1, LastUsedTime: 1_795_000_500 },
    { ID: "c2", Name: "Amigo Proton", Email: "friend@proton.me", Defaults: 1, LastUsedTime: 1_795_000_100 },
  ];

  let localKey = "";
  let tokens = { uid: "uid-owner", access: "access-1", refresh: "refresh-1" };
  let eventSeq = 0;
  const pending: { ID: string; Action: number; Message: Record<string, unknown> }[] = [];
  const eventId = (n: number) => `ev-${n}`;

  const account: FakeAccount = {
    email,
    userKey: user.privateKey,
    addressKey: address.privateKey,
    aliasKey: alias.privateKey,
    friendKey: friend.privateKey,
    requests: [],
    sent: {},
    unsubscribed: [],
    forkApproved: false,
    expireAccessOnce: false,
    breakAddressToken: false,
    eventsFailing: false,
    revoked: false,
    deliver: (id, meta) => {
      const message = {
        ID: id, ConversationID: `${id}-t`, AddressID: "addr-1", Subject: meta.subject,
        Sender: { Name: "", Address: meta.from }, ToList: [{ Address: email }], CCList: [],
        Time: 1_795_000_100, Unread: 1, NumAttachments: 0, LabelIDs: meta.labels,
      };
      messages[id] = message;
      pending.push({ ID: id, Action: 1, Message: message });
    },
    setUnread: (id, unread) => {
      messages[id]!.Unread = unread ? 1 : 0;
    },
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
        if (account.revoked || b.RefreshToken !== tokens.refresh) return reply(422, { Code: 10013, Error: "invalid refresh" });
        tokens = { uid: tokens.uid, access: `access-${Date.now()}`, refresh: `refresh-${Date.now()}` };
        return reply(200, { AccessToken: tokens.access, RefreshToken: tokens.refresh });
      }
      if (account.revoked || bearer !== `Bearer ${tokens.access}` || (account.expireAccessOnce && route === "GET /mail/v4/messages") || account.expireOnRoute === route) {
        account.expireAccessOnce = false;
        if (account.expireOnRoute === route) account.expireOnRoute = undefined;
        if (bearer === `Bearer ${tokens.access}`) tokens = { ...tokens, access: "expired" };
        return reply(401, { Code: 401, Error: "Invalid access token" });
      }
      if (account.failOnRoute === route) return reply(422, { Code: 2500, Error: "Not now" });
      if (route === "DELETE /core/v4/auth") return reply(200, {});
      if (route === "GET /core/v4/users") return reply(200, { User: userRecord });
      if (route === "GET /core/v4/addresses") {
        const record = account.breakAddressToken ? { ...addressRecord, Keys: addressRecord.Keys.map((k) => ({ ...k, Signature: tokenSignatureOther })) } : addressRecord;
        return reply(200, { Addresses: [record, aliasRecord] });
      }
      if (route === "PUT /auth/v4/sessions/local/key") {
        localKey = (body as { Key: string }).Key;
        return reply(200, {});
      }
      if (route === "GET /auth/v4/sessions/local/key") return reply(200, { ClientKey: localKey });
      if (route === "GET /core/v4/events/latest") {
        // The latest position is past every change made so far.
        if (pending.length) {
          eventSeq += 1;
          pending.splice(0);
        }
        return reply(200, { EventID: eventId(eventSeq) });
      }
      const events = /^GET \/core\/v4\/events\/ev-(\d+)$/.exec(route);
      if (events) {
        if (account.eventsFailing) return reply(503, { Code: 503, Error: "unavailable" });
        if (Number(events[1]) !== eventSeq || pending.length === 0) return reply(200, { EventID: `ev-${events[1]}`, More: 0, Refresh: 0 });
        eventSeq += 1;
        return reply(200, { EventID: eventId(eventSeq), More: 0, Refresh: 0, Messages: pending.splice(0) });
      }
      if (route === "POST /mail/v4/messages" && request.headers.get("X-HTTP-Method-Override") === "GET") {
        const ids = (body as { ID: string[] }).ID;
        const found = ids.filter((id) => messages[id]).map((id) => {
          const { Body: _, ...meta } = messages[id]!;
          return meta;
        });
        return reply(200, { Messages: found });
      }
      if (route === "GET /mail/v4/messages/count") {
        return reply(200, {
          Counts: [
            { LabelID: "0", Total: 5, Unread: 5 },
            { LabelID: "8", Total: 1, Unread: 0 },
            { LabelID: "10", Total: 1, Unread: 1 },
            { LabelID: "folder-faturas", Total: 3, Unread: 1 },
            { LabelID: "label-urgente", Total: 2, Unread: 2 },
          ],
        });
      }
      if (route === "GET /mail/v4/messages") {
        const wantAtt = url.searchParams.get("Attachments") === "1";
        const label = url.searchParams.get("LabelID");
        const list = Object.values(messages)
          .filter((m) => (!label || (m.LabelIDs as string[] | undefined)?.includes(label)) && (!wantAtt || Number(m.NumAttachments) > 0))
          .map(({ Body: _, ...meta }) => meta);
        return reply(200, { Total: list.length, Messages: list });
      }
      if (route === "GET /mail/v4/conversations") {
        const wantAtt = url.searchParams.get("Attachments") === "1";
        const convs = [
          {
            ID: THREAD_ID,
            Subject: "Fatura de novembro",
            NumMessages: 2,
            NumUnread: 1,
            NumAttachments: 1,
            ContextTime: 1_795_000_000,
            Senders: [{ Name: "Loja", Address: "loja@example.com" }],
            Recipients: [{ Name: "", Address: email }],
            Labels: [{ ID: "0" }, { ID: "10" }, { ID: "5" }],
          },
          {
            ID: `${ALIAS_MSG_ID}-t`,
            Subject: "Contato pelo alias",
            NumMessages: 1,
            NumUnread: 1,
            NumAttachments: 0,
            ContextTime: 1_795_000_050,
            Senders: [{ Name: "Cliente", Address: "cliente@example.com" }],
            Recipients: [{ Name: "", Address: "alias@proton.me" }],
            Labels: [{ ID: "0" }, { ID: "5" }],
          },
        ].filter((c) => !wantAtt || c.NumAttachments > 0);
        return reply(200, { Total: convs.length, Conversations: convs });
      }
      const message = /^GET \/mail\/v4\/messages\/([^/]+)$/.exec(route);
      if (message && messages[message[1]!]) return reply(200, { Message: messages[message[1]!] });
      if (route === `GET /mail/v4/attachments/${ATT_ID}`) return new Response(attData);
      if (route === "GET /core/v4/labels") {
        const type = url.searchParams.get("Type");
        const labels = type === "3"
          ? [{ ID: "folder-faturas", Name: "Faturas", Path: "Faturas", Order: 1 }]
          : [{ ID: "label-urgente", Name: "Urgente", Path: "Urgente", Order: 1 }];
        return reply(200, { Labels: labels });
      }
      if (route === `GET /mail/v4/conversations/${THREAD_ID}`) {
        const { Body: _, ...meta } = messages[MSG_ID]!;
        return reply(200, { Conversation: { Subject: meta.Subject, NumMessages: 1 }, Messages: [meta] });
      }
      if (/^PUT \/mail\/v4\/(messages|conversations)\/(label|unlabel|read|unread)$/.test(route)) {
        const ids = (body as { IDs: string[] }).IDs;
        return reply(200, { Code: 1001, Responses: ids.map((ID) => ({ ID, Response: { Code: 1000 } })) });
      }
      const unsub = /^POST \/mail\/v4\/messages\/([^/]+)\/unsubscribe$/.exec(route);
      if (unsub) {
        account.unsubscribed.push(unsub[1]!);
        return reply(200, {});
      }
      if (route === "PUT /mail/v4/messages/mark/unsubscribed") {
        const ids = (body as { IDs: string[] }).IDs;
        account.unsubscribed.push(...ids);
        return reply(200, { Code: 1001, Responses: ids.map((ID) => ({ ID, Response: { Code: 1000 } })) });
      }
      if (route === "GET /mail/v4/settings") return reply(200, { MailSettings: { Sign: 0 } });
      if (route === "GET /contacts/v4/contacts/emails") {
        const emailQuery = url.searchParams.get("Email");
        if (emailQuery) {
          return reply(200, { ContactEmails: contacts.filter((c) => c.Email.toLowerCase() === emailQuery.toLowerCase()) });
        }
        return reply(200, { Total: contacts.length, ContactEmails: contacts });
      }
      if (route === "GET /core/v4/keys/all") {
        const target = url.searchParams.get("Email");
        if (target === "friend@proton.me") return reply(200, { Address: { Keys: [{ PublicKey: friend.publicKey.armor(), Flags: 3 }] }, Unverified: { Keys: [] } });
        return reply(422, { Code: 33102, Error: "no keys" });
      }
      if (route === "POST /mail/v4/messages") {
        account.sent.drafts = (account.sent.drafts ?? 0) + 1;
        account.sent.draft = body;
        const akp = (body as { AttachmentKeyPackets?: Record<string, string> }).AttachmentKeyPackets;
        const attachments = akp
          ? Object.entries(akp).map(([origId, KeyPackets]) => ({
              ID: `copied-${origId.slice(0, 8)}`,
              Name: "fatura.pdf",
              MIMEType: "application/pdf",
              Size: 24,
              KeyPackets,
            }))
          : [];
        return reply(200, { Message: { ID: "draft-1", Attachments: attachments } });
      }
      const updateDraft = /^PUT \/mail\/v4\/messages\/([^/]+)$/.exec(route);
      if (updateDraft && messages[updateDraft[1]!]) {
        account.sent.updatedDraft = body;
        const m = (body as { Message: Record<string, unknown> }).Message;
        messages[updateDraft[1]!] = { ...messages[updateDraft[1]!], ...m };
        return reply(200, { Message: messages[updateDraft[1]!] });
      }
      const sendDraft = /^POST \/mail\/v4\/messages\/([^/]+)$/.exec(route);
      if (sendDraft) {
        const b = body as { Packages: unknown[]; DeliveryTime?: number };
        account.sent.sentId = sendDraft[1]!;
        account.sent.packages = b.Packages;
        account.sent.deliveryTime = b.DeliveryTime;
        return reply(200, { Sent: { ID: sendDraft[1]! } });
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
