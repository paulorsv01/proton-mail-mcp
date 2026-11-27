import { Parser } from "htmlparser2";
import {
  createMessage,
  decrypt,
  encrypt,
  encryptSessionKey,
  generateSessionKey,
  type PrivateKey,
  readKey,
  readMessage,
  type PublicKey,
} from "openpgp";
import { call, download, id as protonId, ProtonError, type Tokens } from "./api";
import type { AddressRing, Unlocked } from "./keys";
import { fromBase64, toBase64 } from "./sealing";

// Mail operations ported from proton-cli v5.6.0 internal/service/mail.

export const FOLDERS = {
  inbox: "0",
  drafts: "8",
  sent: "7",
  starred: "10",
  archive: "6",
  spam: "4",
  trash: "3",
  all: "5",
} as const;
export type Folder = keyof typeof FOLDERS;

export const MOVE_TARGETS = { inbox: "0", archive: "6", spam: "4", trash: "3" } as const;
export type MoveTarget = keyof typeof MOVE_TARGETS;

type Correspondent = { Name?: string | null; Address: string };

type ApiMessage = {
  ID: string;
  ConversationID: string;
  AddressID: string;
  Subject: string;
  Sender: Correspondent;
  ToList: Correspondent[];
  CCList: Correspondent[];
  BCCList?: Correspondent[];
  ReplyTos?: Correspondent[];
  Time: number;
  Unread: number;
  NumAttachments: number;
  LabelIDs?: string[];
  Body?: string;
  MIMEType?: string;
  Attachments?: { ID: string; Name: string; MIMEType: string; Size: number; KeyPackets?: string }[];
};

const MAX_TEXT = 20_000;

// Newsletters pad their preview text with invisible characters; they cost
// tokens and carry nothing. Blank lines are collapsed for the same reason.
const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u206a-\u206f\u3164\ufeff\uffa0]/g;

export const clean = (value: string) =>
  value
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(INVISIBLE, "")
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const person = (c: Correspondent) => (c.Name && c.Name !== c.Address ? `${c.Name} <${c.Address}>` : c.Address);

function summary(m: ApiMessage) {
  return {
    message_id: m.ID,
    thread_id: m.ConversationID,
    subject: clean(m.Subject),
    from: person(m.Sender),
    to: m.ToList.map(person),
    cc: m.CCList.map(person),
    date: new Date(m.Time * 1000).toISOString(),
    unread: m.Unread === 1,
    attachments: m.NumAttachments,
    ...(m.Attachments?.length
      ? { attachment_list: m.Attachments.map((a) => ({ id: a.ID, name: clean(a.Name), type: a.MIMEType, kb: Math.ceil(a.Size / 1024) })) }
      : {}),
  };
}

export type SearchInput = {
  folder: Folder;
  labelId?: string;
  keyword?: string;
  from?: string;
  to?: string;
  subject?: string;
  after?: string;
  before?: string;
  unread?: boolean;
  page: number;
  pageSize: number;
};

const day = (value: string) => Math.floor(Date.parse(`${value}T00:00:00Z`) / 1000);

// listQuery in messages.go: the folder, optional filters, inclusive UTC days.
export async function search(tokens: Tokens, input: SearchInput) {
  const q = new URLSearchParams({
    LabelID: input.labelId ?? FOLDERS[input.folder],
    Sort: "Time",
    Desc: "1",
    Page: String(input.page),
    PageSize: String(input.pageSize),
  });
  if (input.keyword) q.set("Keyword", input.keyword);
  if (input.from) q.set("From", input.from);
  if (input.to) q.set("To", input.to);
  if (input.subject) q.set("Subject", input.subject);
  if (input.after) q.set("Begin", String(day(input.after)));
  if (input.before) q.set("End", String(day(input.before) + 86_399));
  if (input.unread !== undefined) q.set("Unread", input.unread ? "1" : "0");
  const r = await call<{ Total: number; Messages: ApiMessage[] }>(tokens, "GET", "/mail/v4/messages", { query: q });
  const hasMore = (input.page + 1) * input.pageSize < r.Total;
  return { total: r.Total, page: input.page, has_more: hasMore, next_page: hasMore ? input.page + 1 : null, messages: r.Messages.map(summary) };
}

// The current metadata of up to 100 messages by ID, the way go-proton-api's
// GetMessageMetadataPage asks for it (a POST read as GET, with an ID filter).
// Messages that no longer exist are simply absent.
async function metadata(tokens: Tokens, ids: string[]): Promise<ApiMessage[]> {
  if (ids.length === 0) return [];
  const r = await call<{ Messages: ApiMessage[] }>(tokens, "POST", "/mail/v4/messages", {
    headers: { "X-HTTP-Method-Override": "GET" },
    body: { ID: ids.map(protonId), Page: 0, PageSize: ids.length, Sort: "ID" },
  });
  return r.Messages;
}

export async function metadataByIds(tokens: Tokens, ids: string[]) {
  return (await metadata(tokens, ids)).map((m) => {
    const { to: _to, cc: _cc, attachment_list: _list, ...brief } = summary(m);
    return { ...brief, in_inbox: m.LabelIDs?.includes(FOLDERS.inbox) ?? false };
  });
}

// One line per message or thread for the confirmation card, in the order
// given. Messages come in one request; threads one request each, in parallel.
export type CardItem = { id: string; from: string; domain: string; subject: string; date: string };

const domainOf = (address: string) => address.split("@").pop()?.toLowerCase() ?? "";
const sender = (c?: Correspondent) => ({ from: c ? clean(c.Name || c.Address) : "", domain: c ? domainOf(c.Address) : "" });

export async function cardItems(tokens: Tokens, scope: Scope, ids: string[]): Promise<CardItem[]> {
  if (scope === "messages") {
    const found = new Map((await metadata(tokens, ids)).map((m) => [m.ID, m]));
    return ids.map((id) => {
      const m = found.get(id);
      if (!m) return { id, from: "", domain: "", subject: "Message not found", date: "" };
      return { id, ...sender(m.Sender), subject: clean(m.Subject), date: new Date(m.Time * 1000).toISOString() };
    });
  }
  type Thread = { Subject: string; NumMessages: number; Senders?: Correspondent[]; ContextTime?: number };
  return Promise.all(ids.map(async (id) => {
    const { Conversation: c } = await call<{ Conversation: Thread }>(tokens, "GET", `/mail/v4/conversations/${protonId(id)}`);
    return {
      id,
      ...sender(c.Senders?.[0]),
      subject: `${clean(c.Subject)} (${c.NumMessages} messages)`,
      date: c.ContextTime ? new Date(c.ContextTime * 1000).toISOString() : "",
    };
  }));
}

async function getMessage(tokens: Tokens, id: string): Promise<ApiMessage> {
  return (await call<{ Message: ApiMessage }>(tokens, "GET", `/mail/v4/messages/${protonId(id)}`)).Message;
}

function ringFor(keys: Unlocked, addressId: string): AddressRing {
  const ring = keys.addresses.get(addressId);
  if (!ring || ring.read.length === 0) throw new Error("No unlocked key for this message's address.");
  return ring;
}

async function decryptBody(m: ApiMessage, keys: Unlocked): Promise<string> {
  if (!m.Body) return "";
  const { data } = await decrypt({
    message: await readMessage({ armoredMessage: m.Body }),
    decryptionKeys: ringFor(keys, m.AddressID).read,
    format: "utf8",
  });
  const raw = data as string;
  const mime = (m.MIMEType ?? "text/plain").toLowerCase();
  if (mime === "text/html") return htmlToText(raw);
  if (mime.startsWith("multipart/")) return mimeToText(raw);
  return raw;
}

export function htmlToText(html: string): string {
  const hidden = new Set(["head", "script", "style", "template", "title"]);
  const blocks = new Set(["br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "table"]);
  let depth = 0;
  const parts: string[] = [];
  // A link keeps its address after its text, so the model can tell the owner
  // where it goes. Only web and mailto links; image links add noise.
  const links: { href: string; start: number }[] = [];
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (hidden.has(name)) depth++;
        else if (!depth && blocks.has(name)) parts.push("\n");
        if (name === "a") links.push({ href: attrs.href ?? "", start: parts.length });
      },
      onclosetag(name) {
        if (hidden.has(name)) depth = Math.max(0, depth - 1);
        if (name === "a") {
          const link = links.pop();
          if (depth || !link || !/^(https?:|mailto:)/i.test(link.href) || link.href.length > 200) return;
          const label = clean(parts.slice(link.start).join(""));
          if (label && !label.includes(link.href)) parts.push(` (${link.href})`);
        }
      },
      ontext(text) {
        if (!depth) parts.push(text);
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);
  return clean(parts.join(""));
}

// PGP/MIME bodies arrive as a whole MIME message. Prefer the first text/plain
// part, then text/html.
export function mimeToText(raw: string): string {
  const parts: { type: string; body: string }[] = [];
  const walk = (entity: string) => {
    const split = entity.search(/\r?\n\r?\n/);
    if (split < 0) return;
    const head = entity.slice(0, split).replace(/\r?\n[ \t]+/g, " ");
    const body = entity.slice(split).replace(/^\r?\n\r?\n/, "");
    const type = /content-type:\s*([^;\s]+)/i.exec(head)?.[1]?.toLowerCase() ?? "text/plain";
    const boundary = /boundary="?([^";\r\n]+)"?/i.exec(head)?.[1];
    if (type.startsWith("multipart/") && boundary) {
      for (const child of body.split(`--${boundary}`).slice(1)) {
        if (child.startsWith("--")) break;
        walk(child.replace(/^\r?\n/, ""));
      }
      return;
    }
    const encoding = /content-transfer-encoding:\s*([^\s;]+)/i.exec(head)?.[1]?.toLowerCase();
    parts.push({ type, body: decodeTransfer(body, encoding) });
  };
  walk(raw);
  const plain = parts.find((p) => p.type === "text/plain");
  if (plain) return plain.body;
  const html = parts.find((p) => p.type === "text/html");
  return html ? htmlToText(html.body) : "";
}

function decodeTransfer(body: string, encoding: string | undefined): string {
  if (encoding === "base64") {
    try {
      return new TextDecoder().decode(Uint8Array.from(atob(body.replace(/\s+/g, "")), (c) => c.charCodeAt(0)));
    } catch {
      return body;
    }
  }
  if (encoding === "quoted-printable") {
    const bytes = body
      .replace(/=\r?\n/g, "")
      .replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    return new TextDecoder().decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)));
  }
  return body;
}

function truncate(text: string, max: number) {
  const value = clean(text);
  return { text: value.slice(0, max), truncated: value.length > max };
}

export async function read(tokens: Tokens, keys: Unlocked, id: string, maxChars = MAX_TEXT) {
  const m = await getMessage(tokens, id);
  const body = truncate(await decryptBody(m, keys), maxChars);
  return { ...summary(m), body: body.text, body_truncated: body.truncated };
}

// conversations.go: the thread's metadata, then the newest bodies one by one,
// bounded so a long thread stays inside the plan's subrequest budget.
export async function readThread(tokens: Tokens, keys: Unlocked, id: string, maxMessages: number) {
  const r = await call<{ Conversation: { Subject: string }; Messages: ApiMessage[] }>(
    tokens,
    "GET",
    `/mail/v4/conversations/${protonId(id)}`,
  );
  const newest = [...r.Messages].sort((a, b) => a.Time - b.Time).slice(-maxMessages);
  const messages = [];
  for (const meta of newest) {
    const full = await getMessage(tokens, meta.ID);
    const body = truncate(await decryptBody(full, keys), 4_000);
    messages.push({ ...summary(full), body: body.text, body_truncated: body.truncated });
  }
  return {
    thread_id: id,
    subject: clean(r.Conversation.Subject),
    total_messages: r.Messages.length,
    omitted: r.Messages.length - newest.length,
    messages,
  };
}

type BatchResponse = { Responses?: { ID: string; Response: { Code: number; Error?: string } }[] };

async function batch(tokens: Tokens, path: string, ids: string[], fields: Record<string, unknown> = {}) {
  const r = await call<BatchResponse>(tokens, "PUT", path, { body: { ...fields, IDs: ids } });
  const refused = (r.Responses ?? []).filter((x) => x.Response.Code !== 1000).map((x) => ({ id: x.ID, reason: x.Response.Error ?? "refused" }));
  return { changed: ids.length - refused.length, refused };
}


// mutations.go: the same primitives for messages and for whole threads
// (conversations). Moving is applying a folder; starring is the label 10.
// Marking a thread unread applies within All Mail (scopeOf("")).
export type Scope = "messages" | "conversations";
const STARRED = "10";
const ALL_MAIL = "5";

export type Mutation =
  | { op: "label"; labelId: string }
  | { op: "unlabel"; labelId: string }
  | { op: "read" }
  | { op: "unread" };

export function mutate(tokens: Tokens, scope: Scope, ids: string[], m: Mutation) {
  const base = `/mail/v4/${scope}`;
  switch (m.op) {
    case "label":
    case "unlabel":
      return batch(tokens, `${base}/${m.op}`, ids, { LabelID: m.labelId });
    case "read":
      return batch(tokens, `${base}/read`, ids);
    case "unread":
      return batch(tokens, `${base}/unread`, ids, scope === "conversations" ? { LabelID: ALL_MAIL } : {});
  }
}

export const MARKS = {
  read: { op: "read" },
  unread: { op: "unread" },
  starred: { op: "label", labelId: STARRED },
  unstarred: { op: "unlabel", labelId: STARRED },
} as const satisfies Record<string, Mutation>;
export type Mark = keyof typeof MARKS;

// labels.go: Type 1 is a label, Type 3 a folder. Names are not end-to-end
// encrypted, so they come back as they are.
export type Label = { id: string; name: string; path: string; kind: "folder" | "label" };

export async function listLabels(tokens: Tokens): Promise<Label[]> {
  const get = async (type: 1 | 3) =>
    (await call<{ Labels: { ID: string; Name: string; Path?: string; Order: number }[] }>(tokens, "GET", "/core/v4/labels", {
      query: new URLSearchParams({ Type: String(type) }),
    })).Labels.sort((a, b) => a.Order - b.Order).map((l) => ({
      id: l.ID, name: clean(l.Name), path: clean(l.Path ?? l.Name), kind: type === 3 ? ("folder" as const) : ("label" as const),
    }));
  return [...(await get(3)), ...(await get(1))];
}

// ---- Composing and sending ----

export type Draft = {
  addressId: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  parentId?: string;
  action?: 0 | 1 | 2;
};

const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

export function normalizeAddresses(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const value = raw.trim();
    if (!EMAIL.test(value)) throw new Error(`Invalid address: ${value}`);
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

// Everything this server sends goes out from the owner's address, whichever
// address received the original.
export function sendingAddress(keys: Unlocked, owner: string): AddressRing {
  const ring = [...keys.addresses.values()].find((r) => r.address.Email.toLowerCase() === owner.toLowerCase());
  if (!ring?.write || ring.address.Status !== 1 || ring.address.Send !== 1) {
    throw new Error(`The address ${owner} cannot send, or its key did not unlock.`);
  }
  return ring;
}

function quote(m: ApiMessage, text: string) {
  const when = new Date(m.Time * 1000).toISOString().slice(0, 16).replace("T", " ");
  const quoted = clean(text).slice(0, MAX_TEXT).split("\n").map((line) => `> ${line}`).join("\n");
  return `\n\nOn ${when} UTC, ${person(m.Sender)} wrote:\n${quoted}`;
}

// The reply's recipients are computed here, from the parent, not taken from
// the model: Reply-To if set, else the sender; reply-all adds To and Cc,
// minus the owner's own addresses.
export async function replyDraft(tokens: Tokens, keys: Unlocked, owner: string, parentId: string, text: string, all: boolean): Promise<Draft> {
  const parent = await getMessage(tokens, parentId);
  const own = new Set([...keys.addresses.values()].map((r) => r.address.Email.toLowerCase()));
  const primary = parent.ReplyTos && parent.ReplyTos.length > 0 ? parent.ReplyTos : [parent.Sender];
  const fromParent = (list: Correspondent[]) => list.map((c) => c.Address).filter((a) => !own.has(a.toLowerCase()));
  let to = fromParent(primary);
  let cc = all ? fromParent([...parent.ToList, ...parent.CCList]) : [];
  if (to.length === 0) to = fromParent(parent.ToList);
  to = normalizeAddresses(to);
  cc = normalizeAddresses(cc).filter((a) => !to.some((t) => t.toLowerCase() === a.toLowerCase()));
  const ring = sendingAddress(keys, owner);
  const subject = /^re:/i.test(parent.Subject) ? parent.Subject : `Re: ${parent.Subject}`;
  return {
    addressId: ring.address.ID,
    to,
    cc,
    bcc: [],
    subject: clean(subject),
    body: text + quote(parent, await decryptBody(parent, keys)),
    parentId,
    action: all ? 1 : 0,
  };
}

// Forwarding (compose.go ActionForward = 2, quote.go forwardedMessageMarker):
// the owner's note, then the original's headers and text. The original's
// attachments are not carried over.
export async function forwardDraft(
  tokens: Tokens, keys: Unlocked, owner: string, parentId: string,
  input: { to: string[]; cc: string[]; text: string },
): Promise<Draft> {
  const parent = await getMessage(tokens, parentId);
  const ring = sendingAddress(keys, owner);
  const when = new Date(parent.Time * 1000).toISOString().slice(0, 16).replace("T", " ");
  const header = [
    "------- Forwarded Message -------",
    `From: ${person(parent.Sender)}`,
    `Date: ${when} UTC`,
    `Subject: ${clean(parent.Subject)}`,
    `To: ${parent.ToList.map(person).join(", ")}`,
    ...(parent.CCList.length ? [`Cc: ${parent.CCList.map(person).join(", ")}`] : []),
  ].join("\n");
  const original = clean(await decryptBody(parent, keys)).slice(0, MAX_TEXT);
  const subject = /^(fwd?|enc):/i.test(parent.Subject) ? parent.Subject : `Fwd: ${parent.Subject}`;
  return {
    addressId: ring.address.ID,
    to: normalizeAddresses(input.to),
    cc: normalizeAddresses(input.cc),
    bcc: [],
    subject: clean(subject),
    body: `${input.text ? `${input.text}\n\n` : ""}${header}\n\n${original}`,
    parentId,
    action: 2,
  };
}

// attachments.go: the data packet from /mail/v4/attachments/<id>, joined to
// the key packets listed on the message, opened with the address keys.
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

export async function attachment(tokens: Tokens, keys: Unlocked, messageId: string, attachmentId: string) {
  const m = await getMessage(tokens, messageId);
  const meta = m.Attachments?.find((a) => a.ID === attachmentId);
  if (!meta?.KeyPackets) throw new Error("Attachment not found in this message.");
  if (meta.Size > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment too large (${Math.ceil(meta.Size / 1024 / 1024)} MB; the limit is 8 MB).`);
  const data = await download(tokens, `/mail/v4/attachments/${protonId(attachmentId)}`, MAX_ATTACHMENT_BYTES + 64 * 1024);
  const joined = new Uint8Array([...fromBase64(meta.KeyPackets), ...data]);
  const { data: plain } = await decrypt({
    message: await readMessage({ binaryMessage: joined }),
    decryptionKeys: ringFor(keys, m.AddressID).read,
    format: "binary",
  });
  return { name: clean(meta.Name), mimeType: meta.MIMEType || "application/octet-stream", bytes: plain as Uint8Array };
}

const PKG_INTERNAL = 1;
const PKG_CLEAR = 4;
const KEY_FLAG_NO_ENCRYPT = 4;
const NO_KEYS_CODES = new Set([33101, 33102, 33103]);

type ApiPublicKey = { PublicKey: string; Flags: number; Source?: number };
type Plan = { email: string; kind: typeof PKG_INTERNAL | typeof PKG_CLEAR; key?: PublicKey };

export class RecipientRefused extends Error {}

// recipients.go planRecipient, reduced to what this server sends: Proton
// mailboxes (end-to-end, type 1) and plain external addresses (type 4).
// Anything that would need PGP, a password, signing or MIME is refused.
async function planRecipient(tokens: Tokens, email: string, signExternal: boolean): Promise<Plan> {
  const contacts = await call<{ ContactEmails: { Defaults: number }[] }>(tokens, "GET", "/contacts/v4/contacts/emails", {
    query: new URLSearchParams({ Email: email }),
  });
  if (contacts.ContactEmails.some((c) => c.Defaults !== 1)) {
    throw new RecipientRefused(`The contact ${email} has its own sending settings (key or encryption). Send it from the Proton app.`);
  }
  let keys: { Address?: { Keys: ApiPublicKey[] }; Unverified?: { Keys: ApiPublicKey[] } };
  try {
    keys = await call(tokens, "GET", "/core/v4/keys/all", { query: new URLSearchParams({ Email: email, InternalOnly: "0" }) });
  } catch (error) {
    if (error instanceof ProtonError && NO_KEYS_CODES.has(error.code)) keys = {};
    else throw error;
  }
  const capable = (k: ApiPublicKey) => (k.Flags & KEY_FLAG_NO_ENCRYPT) === 0;
  const proton = keys.Address?.Keys.find(capable) ?? keys.Unverified?.Keys.find((k) => (k.Source ?? 0) === 0 && capable(k));
  if (proton) return { email, kind: PKG_INTERNAL, key: await readKey({ armoredKey: proton.PublicKey }) };
  if (keys.Unverified?.Keys.some(capable)) {
    throw new RecipientRefused(`${email} publishes its own PGP key. Send it from the Proton app.`);
  }
  if (signExternal) {
    throw new RecipientRefused(`Your account signs external messages, and this server does not build PGP/MIME. Nothing was sent to ${email}.`);
  }
  return { email, kind: PKG_CLEAR };
}

async function encryptToSelf(text: string, key: PrivateKey): Promise<string> {
  return encrypt({ message: await createMessage({ text }), encryptionKeys: key.toPublic(), signingKeys: key, format: "armored" }) as Promise<string>;
}

export type SendResult = { draftId: string; recipients: number };

// Each recipient costs two lookups; the plan allows 50 subrequests per call.
export const MAX_RECIPIENTS = 15;

function writeRing(keys: Unlocked, draft: Draft): AddressRing & { write: PrivateKey } {
  const ring = keys.addresses.get(draft.addressId);
  if (!ring?.write) throw new Error("The address's sending key is not unlocked.");
  return ring as AddressRing & { write: PrivateKey };
}

// drafts.go DraftCreate: the body encrypted to the sender's own key.
export async function saveDraft(tokens: Tokens, keys: Unlocked, draft: Draft): Promise<string> {
  const ring = writeRing(keys, draft);
  const list = (emails: string[]) => emails.map((Address) => ({ Address, Name: Address }));
  const name = ring.address.DisplayName || ring.address.Email;
  const created = await call<{ Message: { ID: string } }>(tokens, "POST", "/mail/v4/messages", {
    body: {
      Message: {
        ToList: list(draft.to),
        CCList: list(draft.cc),
        BCCList: list(draft.bcc),
        Subject: draft.subject,
        Sender: { Address: ring.address.Email, Name: name },
        Body: await encryptToSelf(draft.body, ring.write),
        MIMEType: "text/plain",
        AddressID: ring.address.ID,
        Flags: 0,
      },
      ...(draft.parentId ? { ParentID: draft.parentId, Action: draft.action ?? 0 } : {}),
    },
  });
  return created.Message.ID;
}

export async function send(tokens: Tokens, keys: Unlocked, draft: Draft, onDraftCreated: (id: string) => Promise<void>): Promise<SendResult> {
  const writeKey = writeRing(keys, draft).write;
  const all = [...draft.to, ...draft.cc, ...draft.bcc];
  if (all.length === 0) throw new Error("The message has no recipients.");
  if (all.length > MAX_RECIPIENTS) throw new Error(`At most ${MAX_RECIPIENTS} recipients per message.`);

  const settings = await call<{ MailSettings: { Sign: number } }>(tokens, "GET", "/mail/v4/settings");
  const plans: Plan[] = [];
  for (const email of all) plans.push(await planRecipient(tokens, email, settings.MailSettings.Sign === 1));

  const draftId = await saveDraft(tokens, keys, draft);
  await onDraftCreated(draftId);
  // send_packages.go: one text/plain package, the body encrypted once under a
  // fresh session key and signed by the sender; each Proton recipient gets the
  // session key wrapped to their key, plain recipients get it handed to Proton.
  const sessionKey = await generateSessionKey({ encryptionKeys: writeKey.toPublic() });
  const encrypted = (await encrypt({
    message: await createMessage({ text: draft.body }),
    sessionKey,
    signingKeys: writeKey,
    format: "binary",
  })) as Uint8Array;
  const addresses: Record<string, unknown> = {};
  let kind = 0;
  for (const p of plans) {
    kind |= p.kind;
    if (p.kind === PKG_INTERNAL && p.key) {
      const packet = (await encryptSessionKey({ ...sessionKey, encryptionKeys: p.key, format: "binary" })) as Uint8Array;
      addresses[p.email] = { Type: PKG_INTERNAL, BodyKeyPacket: toBase64(packet), Signature: 0 };
    } else {
      addresses[p.email] = { Type: PKG_CLEAR, Signature: 0 };
    }
  }
  const pkg: Record<string, unknown> = { Addresses: addresses, MIMEType: "text/plain", Type: kind, Body: toBase64(encrypted) };
  if (kind & PKG_CLEAR) pkg.BodyKey = { Key: toBase64(sessionKey.data), Algorithm: sessionKey.algorithm };

  await call(tokens, "POST", `/mail/v4/messages/${protonId(draftId)}`, {
    body: { ExpirationTime: null, AutoSaveContacts: 0, Packages: [pkg] },
  });
  return { draftId, recipients: plans.length };
}
