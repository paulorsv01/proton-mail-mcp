import { Parser } from "htmlparser2";
import {
  createMessage,
  decrypt,
  decryptSessionKeys,
  encrypt,
  encryptSessionKey,
  generateSessionKey,
  type PrivateKey,
  readKey,
  readMessage,
  type PublicKey,
  type SessionKey,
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

const FOLDER_BY_ID: Record<string, string> = {
  "0": "inbox",
  "1": "drafts",
  "2": "sent",
  "3": "trash",
  "4": "spam",
  "6": "archive",
  "7": "sent",
  "8": "drafts",
  "10": "starred",
};

export const MOVE_TARGETS = { inbox: "0", archive: "6", spam: "4", trash: "3" } as const;
export type MoveTarget = keyof typeof MOVE_TARGETS;

type Correspondent = { Name?: string | null; Address: string };

type RawUnsubscribeMethods = {
  OneClick?: string;
  HttpClient?: string;
  Mailto?: { ToList?: string[]; Subject?: string; Body?: string };
};

type RawAttachment = {
  ID: string;
  Name: string;
  MIMEType: string;
  Size: number;
  KeyPackets?: string;
  ContentID?: string;
};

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
  Flags?: number;
  Body?: string;
  MIMEType?: string;
  Attachments?: RawAttachment[];
  UnsubscribeMethods?: RawUnsubscribeMethods;
  ParsedHeaders?: Record<string, string | string[] | undefined>;
};

type ApiConversation = {
  ID: string;
  Subject: string;
  NumMessages: number;
  NumUnread: number;
  NumAttachments: number;
  Time?: number;
  ContextTime?: number;
  Senders?: Correspondent[];
  Recipients?: Correspondent[];
  Labels?: { ID: string }[];
};

const MAX_TEXT = 20_000;
const STARRED = "10";
const ALL_MAIL = "5";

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

function readableLabels(ids?: string[]): string[] {
  if (!ids?.length) return [];
  const out = new Set<string>();
  for (const raw of ids) {
    if (raw === ALL_MAIL) continue;
    out.add(FOLDER_BY_ID[raw] ?? raw);
  }
  return [...out];
}

function distinctReplyTo(m: ApiMessage): string[] | undefined {
  if (!m.ReplyTos?.length) return undefined;
  const sender = m.Sender.Address.toLowerCase();
  const list = m.ReplyTos.filter((c) => c.Address && c.Address.toLowerCase() !== sender).map(person);
  return list.length > 0 ? list : undefined;
}

function summary(m: ApiMessage, keys?: Unlocked) {
  const labels = readableLabels(m.LabelIDs);
  const replyTo = distinctReplyTo(m);
  const deliveredTo = keys?.addresses.get(m.AddressID)?.address.Email;
  return {
    message_id: m.ID,
    thread_id: m.ConversationID,
    subject: clean(m.Subject),
    from: person(m.Sender),
    ...(replyTo ? { reply_to: replyTo } : {}),
    to: m.ToList.map(person),
    cc: m.CCList.map(person),
    ...(deliveredTo ? { delivered_to: deliveredTo } : {}),
    date: new Date(m.Time * 1000).toISOString(),
    unread: m.Unread === 1,
    starred: m.LabelIDs?.includes(STARRED) ?? false,
    ...(labels.length ? { labels } : {}),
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
  hasAttachments?: boolean;
  groupBy?: "messages" | "threads";
  page: number;
  pageSize: number;
};

const day = (value: string) => Math.floor(Date.parse(`${value}T00:00:00Z`) / 1000);

// listQuery in messages.go / conversations.go: the folder, optional filters, inclusive UTC days.
export async function search(tokens: Tokens, input: SearchInput) {
  const threads = input.groupBy === "threads";
  const q = new URLSearchParams({
    LabelID: input.labelId ?? FOLDERS[input.folder],
    Sort: "Time",
    Desc: "1",
    Page: String(input.page),
    PageSize: String(input.pageSize),
  });
  if (input.keyword) q.set("Keyword", input.keyword);
  if (input.from) q.set("From", input.from);
  if (input.to) q.set(threads ? "Recipients" : "To", input.to);
  if (input.subject) q.set("Subject", input.subject);
  if (input.after) q.set("Begin", String(day(input.after)));
  if (input.before) q.set("End", String(day(input.before) + 86_399));
  if (input.unread !== undefined) q.set("Unread", input.unread ? "1" : "0");
  if (input.hasAttachments) q.set("Attachments", "1");

  if (threads) {
    const r = await call<{ Total: number; Conversations: ApiConversation[] }>(tokens, "GET", "/mail/v4/conversations", { query: q });
    const hasMore = (input.page + 1) * input.pageSize < r.Total;
    return {
      total: r.Total,
      page: input.page,
      has_more: hasMore,
      next_page: hasMore ? input.page + 1 : null,
      threads: r.Conversations.map((c) => {
        const labelIds = (c.Labels ?? []).map((l) => l.ID);
        const labels = readableLabels(labelIds);
        const ts = c.ContextTime ?? c.Time ?? 0;
        return {
          thread_id: c.ID,
          subject: clean(c.Subject),
          senders: (c.Senders ?? []).map(person),
          recipients: (c.Recipients ?? []).map(person),
          date: ts ? new Date(ts * 1000).toISOString() : "",
          messages: c.NumMessages,
          unread_count: c.NumUnread,
          unread: c.NumUnread > 0,
          starred: labelIds.includes(STARRED),
          ...(labels.length ? { labels } : {}),
          attachments: c.NumAttachments,
        };
      }),
    };
  }

  const r = await call<{ Total: number; Messages: ApiMessage[] }>(tokens, "GET", "/mail/v4/messages", { query: q });
  const hasMore = (input.page + 1) * input.pageSize < r.Total;
  return { total: r.Total, page: input.page, has_more: hasMore, next_page: hasMore ? input.page + 1 : null, messages: r.Messages.map((m) => summary(m)) };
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

// Unsubscribe detection following proton-cli mailinglists.go offerFrom.
export type UnsubscribeInfo =
  | { method: "one-click" }
  | { method: "email"; to: string[]; subject: string; body: string }
  | { method: "link"; link: string };

export function unsubscribeFrom(m: ApiMessage): UnsubscribeInfo | undefined {
  const u = m.UnsubscribeMethods;
  if (u?.OneClick) return { method: "one-click" };
  if (u?.Mailto?.ToList?.length) {
    return {
      method: "email",
      to: u.Mailto.ToList,
      subject: u.Mailto.Subject || "Unsubscribe",
      body: u.Mailto.Body || "Please, unsubscribe me",
    };
  }
  if (u?.HttpClient) return { method: "link", link: u.HttpClient };
  const post = typeof m.ParsedHeaders?.["List-Unsubscribe-Post"] === "string" ? m.ParsedHeaders["List-Unsubscribe-Post"] : "";
  const list = typeof m.ParsedHeaders?.["List-Unsubscribe"] === "string" ? m.ParsedHeaders["List-Unsubscribe"] : "";
  if (post.includes("One-Click") && list.includes("http")) return { method: "one-click" };
  return undefined;
}

export async function read(tokens: Tokens, keys: Unlocked, id: string, maxChars = MAX_TEXT) {
  const m = await getMessage(tokens, id);
  const body = truncate(await decryptBody(m, keys), maxChars);
  const unsub = unsubscribeFrom(m);
  return {
    ...summary(m, keys),
    ...(unsub ? { unsubscribe: unsub.method === "link" ? { method: "link", link: unsub.link } : { method: unsub.method } } : {}),
    body: body.text,
    body_truncated: body.truncated,
  };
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
    messages.push({ ...summary(full, keys), body: body.text, body_truncated: body.truncated });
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
  const [folders, labels] = await Promise.all([get(3), get(1)]);
  return [...folders, ...labels];
}

// counts.go: message counts per system folder, custom folder and label.
export async function listFoldersWithCounts(tokens: Tokens) {
  const [custom, countsRes] = await Promise.all([
    listLabels(tokens),
    call<{ Counts?: { LabelID: string; Total: number; Unread: number }[] }>(tokens, "GET", "/mail/v4/messages/count", {
      query: new URLSearchParams({ OnlyInInboxForCategories: "1" }),
    }),
  ]);
  const byId = new Map((countsRes.Counts ?? []).map((c) => [c.LabelID, { unread: c.Unread, total: c.Total }]));
  const countOf = (id: string) => byId.get(id) ?? { unread: 0, total: 0 };
  const system = (Object.entries(FOLDERS) as [Folder, string][]).map(([name, id]) => ({
    id, name, ...countOf(id),
  }));
  const folders = custom.filter((l) => l.kind === "folder").map((l) => ({ ...l, ...countOf(l.id) }));
  const labels = custom.filter((l) => l.kind === "label").map((l) => ({ ...l, ...countOf(l.id) }));
  return { system, folders, labels };
}

// Contacts: /contacts/v4/contacts/emails holds unencrypted display names and
// addresses, ordered by recency when filtered.
type ApiContactEmail = { ID: string; Email: string; Name?: string; LastUsedTime?: number };

export async function searchContacts(tokens: Tokens, input: { query?: string; limit: number }) {
  const all: ApiContactEmail[] = [];
  const pageSize = 1000;
  for (let page = 0; page < 3; page++) {
    const r = await call<{ Total?: number; ContactEmails?: ApiContactEmail[] }>(tokens, "GET", "/contacts/v4/contacts/emails", {
      query: new URLSearchParams({ Page: String(page), PageSize: String(pageSize) }),
    });
    const items = r.ContactEmails ?? [];
    all.push(...items);
    if (items.length < pageSize || (r.Total !== undefined && all.length >= r.Total)) break;
  }
  const needle = input.query?.trim().toLowerCase();
  const matched = needle
    ? all.filter((c) => (c.Name ?? "").toLowerCase().includes(needle) || c.Email.toLowerCase().includes(needle))
    : all;
  matched.sort((a, b) => (b.LastUsedTime ?? 0) - (a.LastUsedTime ?? 0) || (a.Name || a.Email).localeCompare(b.Name || b.Email));
  return {
    total_matched: matched.length,
    contacts: matched.slice(0, input.limit).map((c) => ({
      name: clean(c.Name ?? ""),
      email: c.Email,
      ...(c.LastUsedTime ? { last_used: new Date(c.LastUsedTime * 1000).toISOString() } : {}),
    })),
  };
}

// ---- Unsubscribe ----

export type UnsubscribeTarget = {
  messageId: string;
  from: string;
  subject: string;
  addressId: string;
  fromEmail: string;
  method: "one-click" | "email";
  mailto?: { to: string[]; subject: string; body: string };
};

export async function inspectUnsubscribe(tokens: Tokens, keys: Unlocked, owner: string, messageId: string): Promise<UnsubscribeTarget> {
  const m = await getMessage(tokens, messageId);
  const info = unsubscribeFrom(m);
  if (!info) throw new Error("This message has no unsubscribe header.");
  if (info.method === "link") {
    throw new Error(`This sender only offers a web unsubscribe page. Open this link in your browser: ${info.link}`);
  }
  const ring = resolveSendingAddress(keys, owner, { parentAddressId: m.AddressID });
  return {
    messageId: m.ID,
    from: person(m.Sender),
    subject: clean(m.Subject),
    addressId: ring.address.ID,
    fromEmail: ring.address.Email,
    method: info.method,
    ...(info.method === "email" ? { mailto: { to: info.to, subject: info.subject, body: info.body } } : {}),
  };
}

export async function executeUnsubscribe(tokens: Tokens, keys: Unlocked, target: UnsubscribeTarget): Promise<string> {
  if (target.method === "one-click") {
    await call(tokens, "POST", `/mail/v4/messages/${protonId(target.messageId)}/unsubscribe`);
    return `Unsubscribed from ${target.from} via Proton one-click.`;
  }
  if (!target.mailto?.to.length) throw new Error("Missing unsubscribe address.");
  const draft: Draft = {
    addressId: target.addressId,
    fromEmail: target.fromEmail,
    to: normalizeAddresses(target.mailto.to),
    cc: [],
    bcc: [],
    subject: target.mailto.subject,
    body: target.mailto.body,
  };
  await send(tokens, keys, draft, async () => undefined);
  await call(tokens, "PUT", "/mail/v4/messages/mark/unsubscribed", { body: { IDs: [target.messageId] } });
  return `Sent unsubscribe e-mail to ${target.mailto.to.join(", ")} and marked ${target.from} as unsubscribed.`;
}

// ---- Composing, drafts and sending ----

export type CarriedAttachment = { id: string; name: string; keyPackets: string; kb: number };

export type Draft = {
  addressId: string;
  fromEmail?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  parentId?: string;
  action?: 0 | 1 | 2;
  parentAddressId?: string;
  carry?: CarriedAttachment[];
  existingDraftId?: string;
  existingAttachments?: { id: string; name: string; kb: number }[];
  sendAt?: number;
  flags?: number;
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

const canSendRing = (ring?: AddressRing): ring is AddressRing & { write: PrivateKey } =>
  Boolean(ring?.write && ring.address.Status === 1 && ring.address.Send === 1);

// Resolves the sending address: explicit `from` alias if given, else the
// receiving alias on replies/forwards when it can send, else the owner address.
export function resolveSendingAddress(
  keys: Unlocked,
  owner: string,
  opts: { from?: string; parentAddressId?: string } = {},
): AddressRing & { write: PrivateKey } {
  if (opts.from) {
    const wanted = opts.from.trim().toLowerCase();
    const match = [...keys.addresses.values()].find((r) => r.address.Email.toLowerCase() === wanted);
    if (!canSendRing(match)) {
      const available = [...keys.addresses.values()].filter(canSendRing).map((r) => r.address.Email);
      throw new Error(`The address ${opts.from} cannot send from this account. Available: ${available.join(", ") || "none"}.`);
    }
    return match;
  }
  if (opts.parentAddressId) {
    const parentRing = keys.addresses.get(opts.parentAddressId);
    if (canSendRing(parentRing)) return parentRing;
  }
  const ownerRing = [...keys.addresses.values()].find((r) => r.address.Email.toLowerCase() === owner.toLowerCase());
  if (!canSendRing(ownerRing)) {
    throw new Error(`The address ${owner} cannot send, or its key did not unlock.`);
  }
  return ownerRing;
}

export function sendingAddress(keys: Unlocked, owner: string): AddressRing {
  return resolveSendingAddress(keys, owner);
}

function quote(m: ApiMessage, text: string) {
  const when = new Date(m.Time * 1000).toISOString().slice(0, 16).replace("T", " ");
  const quoted = clean(text).slice(0, MAX_TEXT).split("\n").map((line) => `> ${line}`).join("\n");
  return `\n\nOn ${when} UTC, ${person(m.Sender)} wrote:\n${quoted}`;
}

// The reply's recipients are computed here, from the parent, not taken from
// the model: Reply-To if set, else the sender; reply-all adds To and Cc,
// minus the owner's own addresses.
export async function replyDraft(
  tokens: Tokens,
  keys: Unlocked,
  owner: string,
  parentId: string,
  text: string,
  all: boolean,
  opts: { from?: string; sendAt?: number } = {},
): Promise<Draft> {
  const parent = await getMessage(tokens, parentId);
  const own = new Set([...keys.addresses.values()].map((r) => r.address.Email.toLowerCase()));
  const primary = parent.ReplyTos && parent.ReplyTos.length > 0 ? parent.ReplyTos : [parent.Sender];
  const fromParent = (list: Correspondent[]) => list.map((c) => c.Address).filter((a) => !own.has(a.toLowerCase()));
  let to = fromParent(primary);
  let cc = all ? fromParent([...parent.ToList, ...parent.CCList]) : [];
  if (to.length === 0) to = fromParent(parent.ToList);
  to = normalizeAddresses(to);
  cc = normalizeAddresses(cc).filter((a) => !to.some((t) => t.toLowerCase() === a.toLowerCase()));
  const ring = resolveSendingAddress(keys, owner, { from: opts.from, parentAddressId: parent.AddressID });
  const subject = /^re:/i.test(parent.Subject) ? parent.Subject : `Re: ${parent.Subject}`;
  return {
    addressId: ring.address.ID,
    fromEmail: ring.address.Email,
    to,
    cc,
    bcc: [],
    subject: clean(subject),
    body: text + quote(parent, await decryptBody(parent, keys)),
    parentId,
    action: all ? 1 : 0,
    ...(opts.sendAt ? { sendAt: opts.sendAt } : {}),
  };
}

// Forwarding (compose.go ActionForward = 2, quote.go forwardedMessageMarker):
// the owner's note, then the original's headers and text. When
// includeAttachments is true, the parent's attachments are carried server-side
// by re-wrapping their session keys without downloading the file bytes.
export async function forwardDraft(
  tokens: Tokens,
  keys: Unlocked,
  owner: string,
  parentId: string,
  input: { to: string[]; cc: string[]; text: string; from?: string; includeAttachments?: boolean; sendAt?: number },
): Promise<Draft> {
  const parent = await getMessage(tokens, parentId);
  const ring = resolveSendingAddress(keys, owner, { from: input.from, parentAddressId: parent.AddressID });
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
  const carry: CarriedAttachment[] = input.includeAttachments
    ? (parent.Attachments ?? [])
        .filter((a): a is RawAttachment & { KeyPackets: string } => Boolean(a.KeyPackets))
        .map((a) => ({ id: a.ID, name: clean(a.Name), keyPackets: a.KeyPackets, kb: Math.ceil(a.Size / 1024) }))
    : [];
  return {
    addressId: ring.address.ID,
    fromEmail: ring.address.Email,
    to: normalizeAddresses(input.to),
    cc: normalizeAddresses(input.cc),
    bcc: [],
    subject: clean(subject),
    body: `${input.text ? `${input.text}\n\n` : ""}${header}\n\n${original}`,
    parentId,
    action: 2,
    ...(carry.length ? { parentAddressId: parent.AddressID, carry } : {}),
    ...(input.sendAt ? { sendAt: input.sendAt } : {}),
  };
}

// Loads a stored draft for editing or sending, checking it is actually in Drafts.
export async function loadExistingDraft(tokens: Tokens, keys: Unlocked, owner: string, draftId: string): Promise<Draft> {
  const m = await getMessage(tokens, draftId);
  const isDraft = m.LabelIDs?.includes(FOLDERS.drafts) || m.LabelIDs?.includes("1");
  if (!isDraft) throw new Error("This message is not a draft.");
  const ring = resolveSendingAddress(keys, owner, { parentAddressId: m.AddressID });
  const body = await decryptBody(m, keys);
  const existingAttachments = (m.Attachments ?? []).map((a) => ({ id: a.ID, name: clean(a.Name), kb: Math.ceil(a.Size / 1024) }));
  return {
    addressId: ring.address.ID,
    fromEmail: ring.address.Email,
    to: m.ToList.map((c) => c.Address),
    cc: m.CCList.map((c) => c.Address),
    bcc: (m.BCCList ?? []).map((c) => c.Address),
    subject: clean(m.Subject),
    body,
    existingDraftId: m.ID,
    ...(existingAttachments.length ? { existingAttachments } : {}),
    flags: m.Flags ?? 0,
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

async function unwrapSessionKey(keyPacketsBase64: string, decryptionKeys: PrivateKey[]): Promise<SessionKey> {
  const message = await readMessage({ binaryMessage: fromBase64(keyPacketsBase64) });
  const keys = await decryptSessionKeys({ message, decryptionKeys });
  const first = keys[0];
  if (!first?.algorithm) throw new Error("Could not unwrap attachment session key.");
  return { data: first.data, algorithm: first.algorithm };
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

export type SendResult = { draftId: string; recipients: number; scheduledAt?: string };

// Each recipient costs two lookups; the plan allows 50 subrequests per call.
export const MAX_RECIPIENTS = 15;

function writeRing(keys: Unlocked, draft: Draft): AddressRing & { write: PrivateKey } {
  const ring = keys.addresses.get(draft.addressId);
  if (!ring?.write) throw new Error("The address's sending key is not unlocked.");
  return ring as AddressRing & { write: PrivateKey };
}

async function draftMessagePayload(ring: AddressRing & { write: PrivateKey }, draft: Draft) {
  const list = (emails: string[]) => emails.map((Address) => ({ Address, Name: Address }));
  const name = ring.address.DisplayName || ring.address.Email;
  return {
    ToList: list(draft.to),
    CCList: list(draft.cc),
    BCCList: list(draft.bcc),
    Subject: draft.subject,
    Sender: { Address: ring.address.Email, Name: name },
    Body: await encryptToSelf(draft.body, ring.write),
    MIMEType: "text/plain",
    AddressID: ring.address.ID,
    Flags: draft.flags ?? 0,
  };
}

// drafts.go rekeyCarried: re-wraps carried attachment session keys from the
// parent's address key to the new sender's key so Proton copies them server-side.
async function rekeyCarried(keys: Unlocked, ring: AddressRing & { write: PrivateKey }, draft: Draft): Promise<Record<string, string> | undefined> {
  if (!draft.carry?.length) return undefined;
  const parentRing = draft.parentAddressId ? (keys.addresses.get(draft.parentAddressId) ?? ring) : ring;
  const packets: Record<string, string> = {};
  for (const att of draft.carry) {
    const sk = await unwrapSessionKey(att.keyPackets, parentRing.read);
    const wrapped = (await encryptSessionKey({ ...sk, encryptionKeys: ring.write.toPublic(), format: "binary" })) as Uint8Array;
    packets[att.id] = toBase64(wrapped);
  }
  return packets;
}

// drafts.go DraftCreate: the body encrypted to the sender's own key, plus
// optional carried attachment key packets on a forward.
export async function saveDraft(tokens: Tokens, keys: Unlocked, draft: Draft): Promise<{ id: string; attachments: RawAttachment[] }> {
  const ring = writeRing(keys, draft);
  const packets = await rekeyCarried(keys, ring, draft);
  const created = await call<{ Message: { ID: string; Attachments?: RawAttachment[] } }>(tokens, "POST", "/mail/v4/messages", {
    body: {
      Message: await draftMessagePayload(ring, draft),
      ...(draft.parentId ? { ParentID: draft.parentId, Action: draft.action ?? 0 } : {}),
      ...(packets ? { AttachmentKeyPackets: packets } : {}),
    },
  });
  return { id: created.Message.ID, attachments: created.Message.Attachments ?? [] };
}

// drafts.go DraftUpdate: rewrites an existing draft's metadata and body;
// attachments already on the draft remain untouched.
export async function updateDraft(tokens: Tokens, keys: Unlocked, draftId: string, draft: Draft): Promise<void> {
  const ring = writeRing(keys, draft);
  await call(tokens, "PUT", `/mail/v4/messages/${protonId(draftId)}`, {
    body: { Message: await draftMessagePayload(ring, draft) },
  });
}

type DraftAttachmentKey = { id: string; sessionKey: SessionKey };

async function unwrapDraftAttachments(attachments: RawAttachment[], readKeys: PrivateKey[]): Promise<DraftAttachmentKey[]> {
  const out: DraftAttachmentKey[] = [];
  for (const a of attachments) {
    if (!a.KeyPackets) throw new Error(`Attachment ${a.Name} has no key packets and cannot be sent.`);
    out.push({ id: a.ID, sessionKey: await unwrapSessionKey(a.KeyPackets, readKeys) });
  }
  return out;
}

export async function send(
  tokens: Tokens,
  keys: Unlocked,
  draft: Draft,
  onDraftCreated: (id: string) => Promise<void>,
  opts: { edited?: boolean } = {},
): Promise<SendResult> {
  const ring = writeRing(keys, draft);
  const writeKey = ring.write;
  const all = [...draft.to, ...draft.cc, ...draft.bcc];
  if (all.length === 0) throw new Error("The message has no recipients.");
  if (all.length > MAX_RECIPIENTS) throw new Error(`At most ${MAX_RECIPIENTS} recipients per message.`);

  const settings = await call<{ MailSettings: { Sign: number } }>(tokens, "GET", "/mail/v4/settings");
  const plans: Plan[] = [];
  for (const email of all) plans.push(await planRecipient(tokens, email, settings.MailSettings.Sign === 1));

  let draftId: string;
  let draftAttachments: RawAttachment[];
  if (draft.existingDraftId) {
    draftId = draft.existingDraftId;
    if (opts.edited) await updateDraft(tokens, keys, draftId, draft);
    const current = await getMessage(tokens, draftId);
    draftAttachments = current.Attachments ?? [];
    await onDraftCreated(draftId);
  } else {
    const saved = await saveDraft(tokens, keys, draft);
    draftId = saved.id;
    draftAttachments = saved.attachments;
    await onDraftCreated(draftId);
  }

  const attKeys = await unwrapDraftAttachments(draftAttachments, ring.read);

  // send_packages.go: one text/plain package, the body encrypted once under a
  // fresh session key and signed by the sender; each Proton recipient gets the
  // session key (and any attachment session keys) wrapped to their key, plain
  // recipients get them handed to Proton.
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
      const entry: Record<string, unknown> = { Type: PKG_INTERNAL, BodyKeyPacket: toBase64(packet), Signature: 0 };
      if (attKeys.length) {
        const akp: Record<string, string> = {};
        for (const ak of attKeys) {
          const wrapped = (await encryptSessionKey({ ...ak.sessionKey, encryptionKeys: p.key, format: "binary" })) as Uint8Array;
          akp[ak.id] = toBase64(wrapped);
        }
        entry.AttachmentKeyPackets = akp;
      }
      addresses[p.email] = entry;
    } else {
      addresses[p.email] = { Type: PKG_CLEAR, Signature: 0 };
    }
  }
  const pkg: Record<string, unknown> = { Addresses: addresses, MIMEType: "text/plain", Type: kind, Body: toBase64(encrypted) };
  if (kind & PKG_CLEAR) {
    pkg.BodyKey = { Key: toBase64(sessionKey.data), Algorithm: sessionKey.algorithm };
    if (attKeys.length) {
      const clearAtts: Record<string, { Key: string; Algorithm: string }> = {};
      for (const ak of attKeys) {
        clearAtts[ak.id] = { Key: toBase64(ak.sessionKey.data), Algorithm: ak.sessionKey.algorithm };
      }
      pkg.AttachmentKeys = clearAtts;
    }
  }

  const sendBody: Record<string, unknown> = { ExpirationTime: null, AutoSaveContacts: 0, Packages: [pkg] };
  if (draft.sendAt) sendBody.DeliveryTime = draft.sendAt;

  await call(tokens, "POST", `/mail/v4/messages/${protonId(draftId)}`, { body: sendBody });
  return {
    draftId,
    recipients: plans.length,
    ...(draft.sendAt ? { scheduledAt: new Date(draft.sendAt * 1000).toISOString() } : {}),
  };
}
