import { DurableObject } from "cloudflare:workers";
import { anonymousSession, APP_VERSION, call, id as protonId, ProtonError, refresh, rememberHumanVerification, revoke, type Tokens, verifyUrl } from "./proton/api";
import { EVENT_CREATE, EVENT_DELETE, eventsAfter, latestEventId, mustResync } from "./proton/events";
import { getAddresses, getUser, type Unlocked, unlock } from "./proton/keys";
import * as mail from "./proton/mail";
import { forkCode, fromBase64, openForkPayload, toBase64, unwrapKeyPassword, wrapKeyPassword } from "./proton/sealing";

const ACTION_TTL_MS = 15 * 60 * 1000;
const FORK_LIFE_MS = 9 * 60 * 1000;
const LOCAL_KEY_PATH = "/auth/v4/sessions/local/key";
const MIN_SCHEDULE_LEAD_S = 60;
const MAX_SCHEDULE_LEAD_S = 90 * 24 * 3600;

// The watcher: an alarm reads Proton's event stream every minute and notes the
// IDs of messages that arrive in the Inbox. Only IDs and times are stored;
// whats_new asks Proton for the current metadata when it is called.
const POLL_MS = 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const STALE_MS = 10 * 60 * 1000;
const ARRIVALS_KEEP_MS = 7 * 24 * 3600 * 1000;
const MAX_EVENT_PAGES = 10;
const WHATS_NEW_SCAN = 100;

type PollerRow = { event_id: string | null; polled_at: number | null; error: string | null; gap_at: number | null };
export type WhatsNewInput = { since?: number; includeRead: boolean; limit: number };

export type ActionKind = "send" | "draft" | "organize" | "unsubscribe";

// One change to a group of messages or threads, as the assistant asks for it.
export type ChangeInput = {
  message_ids?: string[];
  thread_ids?: string[];
  move_to?: string;
  mark?: mail.Mark;
  add_label?: string;
  remove_label?: string;
};
// The same change as Proton runs it. name and done say it before and after.
type Step = { mutation: mail.Mutation; name: string; done: string };
type Change = { scope: mail.Scope; ids: string[]; steps: Step[] };
type Payloads = { send: mail.Draft; draft: mail.Draft; organize: Change[]; unsubscribe: mail.UnsubscribeTarget };

export type Field = { label: string; value: string };
export type ActionMeta = {
  /** What it is about. It stays on the card when the rest folds away. */
  title: string;
  /** The question to the owner, and the button that answers yes. */
  ask: string;
  actionLabel: string;
  fields: Field[];
  changes: { title: string; noun: string; items: mail.CardItem[] }[];
  canSaveDraft?: boolean;
  /** The text the owner may edit. */
  draft?: { subject: string; body: string };
};
export type Prepared = ActionMeta & { actionId: string; nonce: string; expiresAt: number };
/** keep: the IDs that stay ticked, one list per change. */
export type ConfirmOptions = { keep?: string[][]; subject?: string; body?: string; saveAsDraft?: boolean };
export type ActionPreview = ActionMeta & { status: string; result: string; expiresAt: number };

type StoredPayload<K extends ActionKind = ActionKind> = { data: Payloads[K]; meta: ActionMeta };

const CANCELLED = "Cancelled. Nothing was changed.";
const REPLACED = "This card was replaced by a newer one.";
// One lookup lists up to 100 messages, and each thread costs one of the 50
// subrequests the plan allows per call.
export const MAX_MESSAGES = 100;
export const MAX_THREADS = 25;
const BATCH = 25; // IDs in one write to Proton.
const MOVES: Record<mail.MoveTarget, [name: string, done: string]> = {
  inbox: ["Move to Inbox", "moved to Inbox"],
  archive: ["Archive", "archived"],
  spam: ["Move to Spam", "moved to Spam"],
  trash: ["Move to Trash", "moved to Trash"],
};
const MARKED: Record<mail.Mark, [name: string, done: string]> = {
  read: ["Mark as read", "marked as read"],
  unread: ["Mark as unread", "marked as unread"],
  starred: ["Star", "starred"],
  unstarred: ["Remove star", "unstarred"],
};
const nounOf = (scope: mail.Scope) => (scope === "conversations" ? "thread" : "message");
const count = (scope: mail.Scope, n: number) => `${n} ${nounOf(scope)}${n === 1 ? "" : "s"}`;

// What an operation reports back. Errors are plain text for the model and the owner.
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

export type EnrollStep =
  | { state: "waiting" }
  | { state: "verify"; url: string }
  | { state: "done"; email: string }
  | { state: "failed"; reason: string };

type SessionRow = { uid: string; access: string; refresh: string; user_id: string; email: string; key_blob: string };
type EnrollRow = { selector: string; fork_key: string; anon: string; expires_at: number };
type ActionRow = { kind: string; payload: string; nonce_hash: string; status: string; result: string; expires_at: number };

class NotEnrolled extends Error {
  constructor() {
    super("There is no Proton session, or it expired. Set ENROLL_OPEN=1, open /admin on the Worker and scan the QR code with the Proton app.");
  }
}

function parseSchedule(sendAt?: string): number | undefined {
  if (!sendAt) return undefined;
  const ms = Date.parse(sendAt);
  if (!Number.isFinite(ms)) throw new Error("Invalid send_at timestamp. Use an ISO-8601 date-time with timezone offset.");
  const sec = Math.floor(ms / 1000);
  const now = Math.floor(Date.now() / 1000);
  if (sec < now + MIN_SCHEDULE_LEAD_S) throw new Error("Scheduled send_at must be at least 1 minute in the future.");
  if (sec > now + MAX_SCHEDULE_LEAD_S) throw new Error("Scheduled send_at cannot be more than 90 days in the future.");
  return sec;
}

// One instance holds the owner's Proton session, the opened keys (in memory
// only), the sign-in in progress and the actions waiting for a click.
export class Mailbox extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private keys?: { uid: string; unlocked: Unlocked };
  private queue: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS session (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      uid TEXT NOT NULL, access TEXT NOT NULL, refresh TEXT NOT NULL,
      user_id TEXT NOT NULL, email TEXT NOT NULL, key_blob TEXT NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS enrollments (
      id TEXT PRIMARY KEY, selector TEXT NOT NULL, fork_key TEXT NOT NULL, anon TEXT NOT NULL, expires_at INTEGER NOT NULL
    )`);
    this.sql.exec("DROP TABLE IF EXISTS probes");
    this.sql.exec("DROP TABLE IF EXISTS actions");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pending_actions (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, nonce_hash TEXT NOT NULL,
      status TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL
    )`);
    // Prepared by a version that had one tool for each of these.
    this.sql.exec("UPDATE pending_actions SET status = 'expired' WHERE status = 'pending' AND kind IN ('move', 'mark', 'label')");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS poller (
      id INTEGER PRIMARY KEY CHECK (id = 1), event_id TEXT, polled_at INTEGER, error TEXT, gap_at INTEGER
    )`);
    this.sql.exec("INSERT OR IGNORE INTO poller (id) VALUES (1)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS arrivals (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE, seen_at INTEGER NOT NULL
    )`);
    // A session that existed before the watcher, or whose alarm was lost,
    // starts being watched on the next request.
    void ctx.blockConcurrencyWhile(() => this.ensureWatching(POLL_MS));
  }

  // ---- The watcher ----

  private async ensureWatching(delay: number): Promise<void> {
    if (this.session() && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  private poller(): PollerRow {
    return this.sql.exec<PollerRow>("SELECT event_id, polled_at, error, gap_at FROM poller WHERE id = 1").one();
  }

  // Never throws: an alarm that throws is retried a few times and then given
  // up, so every outcome schedules the next check, except a lost session.
  override async alarm(): Promise<void> {
    let next: number | undefined = POLL_MS;
    try {
      await this.serial(() => this.withSession((t) => this.poll(t)));
    } catch (error) {
      if (error instanceof NotEnrolled) {
        next = undefined;
      } else {
        next = RETRY_MS;
        this.sql.exec("UPDATE poller SET error = ? WHERE id = 1", this.explain(error));
      }
      console.log(JSON.stringify({ event: "poll_failed", stopped: next === undefined }));
    } finally {
      if (next !== undefined) await this.ctx.storage.setAlarm(Date.now() + next);
    }
  }

  // The first run only records where the stream is, so mail already in the
  // Inbox is not reported as new.
  private async poll(tokens: Tokens): Promise<void> {
    const now = Date.now();
    let eventId = this.poller().event_id;
    if (!eventId) {
      eventId = await latestEventId(tokens);
    } else {
      let arrived = 0;
      for (let page = 0; page < MAX_EVENT_PAGES; page++) {
        const events = await eventsAfter(tokens, eventId);
        if (mustResync(events)) {
          eventId = await latestEventId(tokens);
          this.sql.exec("UPDATE poller SET gap_at = ? WHERE id = 1", now);
          break;
        }
        for (const e of events.Messages ?? []) {
          if (e.Action === EVENT_CREATE && e.Message?.LabelIDs?.includes(mail.FOLDERS.inbox)) {
            arrived += this.sql.exec("INSERT OR IGNORE INTO arrivals (message_id, seen_at) VALUES (?, ?)", e.ID, now).rowsWritten;
          } else if (e.Action === EVENT_DELETE) {
            this.sql.exec("DELETE FROM arrivals WHERE message_id = ?", e.ID);
          }
        }
        eventId = events.EventID;
        if (!events.More) break;
      }
      if (arrived) console.log(JSON.stringify({ event: "poll", arrived }));
    }
    this.sql.exec("DELETE FROM arrivals WHERE seen_at < ?", now - ARRIVALS_KEEP_MS);
    this.sql.exec("UPDATE poller SET event_id = ?, polled_at = ?, error = NULL WHERE id = 1", eventId, now);
  }

  // With since, the arrivals after that cursor, read or not unless asked.
  // Without it, what arrived in the last week and is still unread in the Inbox.
  whatsNew(input: WhatsNewInput) {
    return this.run(async (t) => {
      await this.ensureWatching(1000);
      const rows = input.since === undefined
        ? this.sql.exec<{ seq: number; message_id: string }>(
          "SELECT seq, message_id FROM arrivals ORDER BY seq DESC LIMIT ?", WHATS_NEW_SCAN,
        ).toArray()
        : this.sql.exec<{ seq: number; message_id: string }>(
          "SELECT seq, message_id FROM arrivals WHERE seq > ? ORDER BY seq ASC LIMIT ?", input.since, input.limit,
        ).toArray();
      const found = await mail.metadataByIds(t, rows.map((r) => r.message_id));
      const present = new Set(found.map((m) => m.message_id));
      for (const r of rows) if (!present.has(r.message_id)) this.sql.exec("DELETE FROM arrivals WHERE seq = ?", r.seq);
      const order = new Map(rows.map((r) => [r.message_id, r.seq]));
      const messages = found
        .filter((m) => input.includeRead || (m.unread && m.in_inbox))
        .sort((a, b) => order.get(b.message_id)! - order.get(a.message_id)!)
        .slice(0, input.limit);
      const newest = this.sql.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM arrivals").one().seq ?? 0;
      const scanned = input.since === undefined ? newest : Math.max(input.since, ...rows.map((r) => r.seq));
      return {
        cursor: String(scanned),
        has_more: input.since !== undefined && scanned < newest,
        messages,
        watcher: this.watcherStatus(),
      };
    });
  }

  private watcherStatus() {
    const p = this.poller();
    const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
    const stale = p.polled_at === null || Date.now() - p.polled_at > STALE_MS;
    return {
      last_check: iso(p.polled_at),
      state: p.error ? "failing" : stale ? "stale" : "ok",
      ...(p.error ? { error: p.error } : {}),
      ...(stale || p.error ? { warning: "The watcher has not read Proton recently: mail may be missing from this list. Use search_mail to be sure." } : {}),
      ...(p.gap_at ? { gap_at: iso(p.gap_at), gap: "Proton reset its change stream then; mail that arrived around that time may be missing." } : {}),
    };
  }

  // Every Proton call runs one at a time: a refresh token is single-use, and
  // two concurrent refreshes would end the session.
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private session(): SessionRow | undefined {
    return this.sql.exec<SessionRow>("SELECT uid, access, refresh, user_id, email, key_blob FROM session WHERE id = 1").toArray()[0];
  }

  private tokens(row: SessionRow): Tokens {
    return { uid: row.uid, access: row.access, refresh: row.refresh };
  }

  // A 401 about the token renews the session once (client.go renewSession);
  // a refused refresh means signing in again (sessionRefused).
  // canRetry says whether running the work again is safe: a send that already
  // created its draft is not repeated, so a token that expires halfway can never
  // produce a second message.
  private async withSession<T>(work: (tokens: Tokens) => Promise<T>, canRetry: () => boolean = () => true): Promise<T> {
    const row = this.session();
    if (!row) throw new NotEnrolled();
    try {
      return await work(this.tokens(row));
    } catch (error) {
      if (!(error instanceof ProtonError) || !error.tokenRejected || !canRetry()) throw error;
    }
    let renewed: Tokens;
    try {
      renewed = await refresh(this.tokens(row));
    } catch (error) {
      if (error instanceof ProtonError && [400, 401, 422].includes(error.status)) {
        this.sql.exec("DELETE FROM session");
        this.keys = undefined;
        throw new NotEnrolled();
      }
      throw error;
    }
    this.sql.exec("UPDATE session SET access = ?, refresh = ? WHERE id = 1", renewed.access, renewed.refresh);
    return work(renewed);
  }

  private async unlocked(tokens: Tokens): Promise<Unlocked> {
    if (this.keys?.uid === tokens.uid) return this.keys.unlocked;
    const row = this.session();
    if (!row) throw new NotEnrolled();
    const { ClientKey } = await call<{ ClientKey: string }>(tokens, "GET", LOCAL_KEY_PATH);
    const keyPassword = await unwrapKeyPassword(row.key_blob, fromBase64(ClientKey));
    const [user, addresses] = await Promise.all([getUser(tokens), getAddresses(tokens)]);
    const opened = await unlock(user, addresses, keyPassword);
    this.keys = { uid: tokens.uid, unlocked: opened };
    return opened;
  }

  private run<T>(work: (tokens: Tokens) => Promise<T>): Promise<Outcome<T>> {
    return this.serial(async () => {
      try {
        return { ok: true as const, value: await this.withSession(work) };
      } catch (error) {
        return { ok: false as const, error: this.explain(error) };
      }
    });
  }

  private explain(error: unknown): string {
    if (error instanceof NotEnrolled || error instanceof mail.RecipientRefused) return error.message;
    if (error instanceof ProtonError) {
      if (error.hv) {
        rememberHumanVerification(error.hv.token);
        const url = verifyUrl(error.hv);
        return url
          ? `Proton asked for human verification. Open ${url}, solve the CAPTCHA and ask again.`
          : "Proton asked for a verification that can only be done in the Proton app or website.";
      }
      return `Proton refused the request (HTTP ${error.status}, code ${error.code}): ${error.message}`;
    }
    return error instanceof Error ? error.message : "Unexpected error.";
  }

  // ---- Sign-in with the Proton app (session fork, app/app.go LoginQR) ----

  status(): { enrolled: boolean; email?: string } {
    const row = this.session();
    return row ? { enrolled: true, email: row.email } : { enrolled: false };
  }

  async startEnrollment(): Promise<Outcome<{ enrollId: string; code: string }>> {
    return this.serial(async () => {
      try {
        this.sql.exec("DELETE FROM enrollments WHERE expires_at < ?", Date.now());
        const anon = await anonymousSession();
        const fork = await call<{ Selector: string; UserCode: string }>(anon, "GET", "/auth/v4/sessions/forks");
        const key = crypto.getRandomValues(new Uint8Array(32));
        const enrollId = crypto.randomUUID();
        this.sql.exec(
          "INSERT INTO enrollments (id, selector, fork_key, anon, expires_at) VALUES (?, ?, ?, ?, ?)",
          enrollId, fork.Selector, toBase64(key), JSON.stringify(anon), Date.now() + FORK_LIFE_MS,
        );
        return { ok: true as const, value: { enrollId, code: forkCode(fork.UserCode, key, APP_VERSION) } };
      } catch (error) {
        return { ok: false as const, error: this.explain(error) };
      }
    });
  }

  async pollEnrollment(enrollId: string): Promise<EnrollStep> {
    return this.serial(async () => {
      const row = this.sql.exec<EnrollRow>("SELECT selector, fork_key, anon, expires_at FROM enrollments WHERE id = ?", enrollId).toArray()[0];
      if (!row) return { state: "failed", reason: "This QR code no longer exists. Reload the page." };
      if (row.expires_at < Date.now()) {
        this.sql.exec("DELETE FROM enrollments WHERE id = ?", enrollId);
        return { state: "failed", reason: "The QR code expired. Reload the page." };
      }
      const anon = JSON.parse(row.anon) as Tokens;
      let approved: { UID: string; AccessToken: string; RefreshToken: string; Payload: string };
      try {
        approved = await call(anon, "GET", `/auth/v4/sessions/forks/${protonId(row.selector)}`);
      } catch (error) {
        // An unclaimed fork answers 422 (proton/fork.go PullFork).
        if (error instanceof ProtonError && error.status === 422 && !error.hv) return { state: "waiting" };
        if (error instanceof ProtonError && error.hv) {
          rememberHumanVerification(error.hv.token);
          const url = verifyUrl(error.hv);
          if (url) return { state: "verify", url };
        }
        return { state: "failed", reason: this.explain(error) };
      }
      this.sql.exec("DELETE FROM enrollments WHERE id = ?", enrollId);
      const tokens: Tokens = { uid: approved.UID, access: approved.AccessToken, refresh: approved.RefreshToken };
      try {
        return await this.adopt(tokens, fromBase64(row.fork_key), approved.Payload);
      } catch (error) {
        await revoke(tokens).catch(() => undefined);
        return { state: "failed", reason: this.explain(error) };
      }
    });
  }

  // The account is checked before the key password is opened: a session for
  // any other account is revoked and never stored.
  private async adopt(tokens: Tokens, forkKey: Uint8Array, payload: string): Promise<EnrollStep> {
    const owner = this.env.OWNER_EMAIL.toLowerCase();
    const [user, addresses] = await Promise.all([getUser(tokens), getAddresses(tokens)]);
    const refuse = async (reason: string): Promise<EnrollStep> => {
      await revoke(tokens).catch(() => undefined);
      return { state: "failed", reason };
    };
    if (!addresses.some((a) => a.Email.toLowerCase() === owner)) {
      return refuse(`This Proton account is not ${this.env.OWNER_EMAIL}. The session was ended.`);
    }
    const previous = this.session();
    if (previous && previous.user_id !== user.ID) return refuse("This server is already linked to another Proton account.");
    const keyPassword = await openForkPayload(forkKey, payload);
    if (!keyPassword) return refuse("The app approved without releasing the keys. Try again from the Proton app on your phone.");
    const opened = await unlock(user, addresses, keyPassword);
    const ownRing = [...opened.addresses.values()].find((r) => r.address.Email.toLowerCase() === owner);
    if (!ownRing?.write || ownRing.read.length === 0) {
      const why = opened.skipped.filter((s) => s.owner.toLowerCase() === owner).map((s) => s.reason).join("; ");
      console.log(JSON.stringify({ event: "enroll_keys_failed", skipped: opened.skipped }));
      return refuse(`The keys of ${this.env.OWNER_EMAIL} did not unlock${why ? ` (${why})` : ""}. Nothing was stored.`);
    }
    const clientKey = crypto.getRandomValues(new Uint8Array(32));
    await call(tokens, "PUT", LOCAL_KEY_PATH, { body: { Key: toBase64(clientKey) } });
    const blob = await wrapKeyPassword(keyPassword, clientKey);
    this.sql.exec(
      "INSERT OR REPLACE INTO session (id, uid, access, refresh, user_id, email, key_blob) VALUES (1, ?, ?, ?, ?, ?, ?)",
      tokens.uid, tokens.access, tokens.refresh, user.ID, this.env.OWNER_EMAIL, blob,
    );
    this.keys = { uid: tokens.uid, unlocked: opened };
    if (previous && previous.uid !== tokens.uid) await revoke(this.tokens(previous)).catch(() => undefined);
    await this.ensureWatching(POLL_MS);
    return { state: "done", email: this.env.OWNER_EMAIL };
  }

  // ---- Reads ----

  // A live check: the session answers and the keys of every sending address open.
  account() {
    return this.run(async (t) => {
      const keys = await this.unlocked(t);
      return {
        email: this.env.OWNER_EMAIL,
        addresses: [...keys.addresses.values()].map((r) => ({
          address: r.address.Email,
          can_send: r.address.Send === 1 && Boolean(r.write),
          keys_open: r.read.length,
        })),
        keys_skipped: keys.skipped.length,
      };
    });
  }

  search(input: mail.SearchInput) {
    return this.run((t) => mail.search(t, input));
  }

  read(id: string) {
    return this.run(async (t) => mail.read(t, await this.unlocked(t), id));
  }

  thread(id: string, maxMessages: number) {
    return this.run(async (t) => mail.readThread(t, await this.unlocked(t), id, maxMessages));
  }

  folders() {
    return this.run((t) => mail.listFoldersWithCounts(t));
  }

  contacts(query: string | undefined, limit: number) {
    return this.run((t) => mail.searchContacts(t, { query, limit }));
  }

  attachment(messageId: string, attachmentId: string) {
    return this.run(async (t) => mail.attachment(t, await this.unlocked(t), messageId, attachmentId));
  }

  // ---- Prepared actions ----

  prepareNew(
    input: { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string; from?: string; sendAt?: string },
    kind: "send" | "draft" = "send",
  ) {
    return this.run(async (t) => {
      const keys = await this.unlocked(t);
      const ring = mail.resolveSendingAddress(keys, this.env.OWNER_EMAIL, { from: input.from });
      const sendAt = kind === "send" ? parseSchedule(input.sendAt) : undefined;
      const draft: mail.Draft = {
        addressId: ring.address.ID,
        fromEmail: ring.address.Email,
        to: mail.normalizeAddresses(input.to),
        cc: mail.normalizeAddresses(input.cc),
        bcc: mail.normalizeAddresses(input.bcc),
        subject: input.subject,
        body: input.body,
        ...(sendAt ? { sendAt } : {}),
      };
      return this.compose(kind, kind === "draft" ? "Draft" : "E-mail", draft);
    });
  }

  prepareReply(
    parentId: string,
    body: string,
    all: boolean,
    kind: "send" | "draft" = "send",
    opts: { from?: string; sendAt?: string } = {},
  ) {
    return this.run(async (t) => {
      const keys = await this.unlocked(t);
      const sendAt = kind === "send" ? parseSchedule(opts.sendAt) : undefined;
      const draft = await mail.replyDraft(t, keys, this.env.OWNER_EMAIL, parentId, body, all, { from: opts.from, sendAt });
      return this.compose(kind, kind === "draft" ? "Reply draft" : "Reply", draft);
    });
  }

  prepareForward(
    parentId: string,
    input: { to: string[]; cc: string[]; text: string; from?: string; includeAttachments?: boolean; sendAt?: string },
  ) {
    return this.run(async (t) => {
      const keys = await this.unlocked(t);
      const sendAt = parseSchedule(input.sendAt);
      const draft = await mail.forwardDraft(t, keys, this.env.OWNER_EMAIL, parentId, { ...input, sendAt });
      return this.compose("send", "Forward", draft, input.includeAttachments === false ? "The original's attachments are not included." : undefined);
    });
  }

  prepareUpdateDraft(
    draftId: string,
    patch: { to?: string[]; cc?: string[]; bcc?: string[]; subject?: string; body?: string; from?: string },
  ) {
    return this.run(async (t) => {
      const keys = await this.unlocked(t);
      const existing = await mail.loadExistingDraft(t, keys, this.env.OWNER_EMAIL, draftId);
      const ring = patch.from
        ? mail.resolveSendingAddress(keys, this.env.OWNER_EMAIL, { from: patch.from })
        : mail.resolveSendingAddress(keys, this.env.OWNER_EMAIL, { parentAddressId: existing.addressId });
      const updated: mail.Draft = {
        ...existing,
        addressId: ring.address.ID,
        fromEmail: ring.address.Email,
        to: patch.to !== undefined ? mail.normalizeAddresses(patch.to) : existing.to,
        cc: patch.cc !== undefined ? mail.normalizeAddresses(patch.cc) : existing.cc,
        bcc: patch.bcc !== undefined ? mail.normalizeAddresses(patch.bcc) : existing.bcc,
        subject: patch.subject !== undefined ? patch.subject : existing.subject,
        body: patch.body !== undefined ? patch.body : existing.body,
      };
      return this.compose("draft", "Draft", updated);
    });
  }

  prepareSendDraft(draftId: string, opts: { sendAt?: string } = {}) {
    return this.run(async (t) => {
      const keys = await this.unlocked(t);
      const sendAt = parseSchedule(opts.sendAt);
      const existing = await mail.loadExistingDraft(t, keys, this.env.OWNER_EMAIL, draftId);
      if (existing.to.length + existing.cc.length + existing.bcc.length === 0) {
        throw new Error("This draft has no recipients. Update it first.");
      }
      const draft: mail.Draft = { ...existing, ...(sendAt ? { sendAt } : {}) };
      return this.compose("send", "Draft", draft);
    });
  }

  // Every card about a message: what it is, to whom, and the text to edit.
  private compose(kind: "send" | "draft", what: string, draft: mail.Draft, attachments?: string) {
    const all = [...draft.to, ...draft.cc, ...draft.bcc];
    const files = [...(draft.carry ?? []), ...(draft.existingAttachments ?? [])];
    const fields: Field[] = [
      { label: "From", value: draft.fromEmail ?? this.env.OWNER_EMAIL },
      { label: "To", value: draft.to.join(", ") },
      { label: "Cc", value: draft.cc.join(", ") },
      { label: "Bcc", value: draft.bcc.join(", ") },
      { label: "Delivery", value: draft.sendAt ? utc(draft.sendAt) : "" },
      { label: "Attachments", value: attachments ?? files.map((a) => `${a.name} (${a.kb} KB)`).join(", ") },
    ];
    return this.prepare(kind, draft, {
      title: `${what} ${all.length ? `to ${all[0]}` : "without recipients"}${all.length > 1 ? ` and ${all.length - 1} more` : ""}`,
      ask: kind === "draft" ? "Save it to Drafts? It is not sent." : draft.sendAt ? "Schedule it?" : "Send it?",
      actionLabel: kind === "draft" ? "Save draft" : draft.sendAt ? "Schedule" : "Send",
      fields: fields.filter((f) => f.value),
      changes: [],
      draft: { subject: draft.subject, body: draft.body },
      ...(kind === "send" ? { canSaveDraft: true } : {}),
    });
  }

  // Everything one triage changes, on one card.
  prepareOrganize(inputs: ChangeInput[]) {
    return this.run(async (t) => {
      const custom = inputs.some((c) => c.add_label || c.remove_label || (c.move_to && !Object.hasOwn(mail.MOVE_TARGETS, c.move_to)));
      const labels = custom ? await mail.listLabels(t) : [];
      const changes = inputs.map((input) => toChange(input, labels));
      const idsOf = (scope: mail.Scope) => [...new Set(changes.filter((c) => c.scope === scope).flatMap((c) => c.ids))];
      const messages = idsOf("messages");
      const threads = idsOf("conversations");
      if (messages.length > MAX_MESSAGES || threads.length > MAX_THREADS) {
        throw new Error(`One card holds up to ${MAX_MESSAGES} messages and ${MAX_THREADS} threads. Prepare the rest after the owner answers this one.`);
      }
      const items = new Map([
        ...(await mail.cardItems(t, "messages", messages)),
        ...(await mail.cardItems(t, "conversations", threads)),
      ].map((item) => [item.id, item]));
      return this.prepare("organize", changes, {
        title: [messages.length && count("messages", messages.length), threads.length && count("conversations", threads.length)].filter(Boolean).join(" and "),
        ask: changes.length === 1 ? "Make this change?" : `Make these ${changes.length} changes?`,
        actionLabel: changes.length === 1 ? changes[0]!.steps[0]!.name : "Apply changes",
        fields: [],
        changes: changes.map((c) => ({
          title: c.steps.map((s, i) => (i ? s.name[0]!.toLowerCase() + s.name.slice(1) : s.name)).join(", "),
          noun: nounOf(c.scope),
          items: c.ids.map((id) => items.get(id)!),
        })),
      });
    });
  }

  prepareUnsubscribe(messageId: string) {
    return this.run(async (t) => {
      const target = await mail.inspectUnsubscribe(t, await this.unlocked(t), this.env.OWNER_EMAIL, messageId);
      return this.prepare("unsubscribe", target, {
        title: target.from,
        ask: "Unsubscribe from this list?",
        actionLabel: "Unsubscribe",
        fields: [
          { label: "Subject", value: target.subject },
          { label: "Method", value: target.method === "one-click" ? "One click, through Proton" : `An e-mail to ${target.mailto!.to.join(", ")} from ${target.fromEmail}` },
        ],
        changes: [],
      });
    });
  }

  private async prepare<K extends ActionKind>(kind: K, data: Payloads[K], meta: ActionMeta): Promise<Prepared> {
    const actionId = crypto.randomUUID();
    const nonce = randomToken();
    const expiresAt = Date.now() + ACTION_TTL_MS;
    const stored: StoredPayload<K> = { data, meta };
    this.sql.exec("DELETE FROM pending_actions WHERE status = 'pending' AND expires_at < ?", Date.now());
    this.sql.exec(
      "INSERT INTO pending_actions (id, kind, payload, nonce_hash, status, expires_at) VALUES (?, ?, ?, ?, 'pending', ?)",
      actionId, kind, JSON.stringify(stored), await sha256(nonce), expiresAt,
    );
    return { actionId, nonce, expiresAt, ...meta };
  }

  // A newer card that corrects this one: the old action can no longer run.
  replace(oldId: string): void {
    this.sql.exec("UPDATE pending_actions SET status = 'replaced', result = ? WHERE id = ? AND status = 'pending'", REPLACED, oldId);
  }

  // How the action stands now. The card asks whenever it loads. Only expired
  // actions are ever deleted.
  actionStatus(id: string): { status: string; result: string } {
    const row = this.sql.exec<{ status: string; result: string; expires_at: number }>(
      "SELECT status, result, expires_at FROM pending_actions WHERE id = ?", id,
    ).toArray()[0];
    if (!row || (row.status === "pending" && row.expires_at < Date.now())) return { status: "expired", result: "" };
    return { status: row.status, result: row.result };
  }

  // Used only by the owner-authenticated /confirm/<id> web page for CLI clients.
  actionPreview(id: string): ActionPreview | undefined {
    const row = this.sql.exec<ActionRow>(
      "SELECT kind, payload, nonce_hash, status, result, expires_at FROM pending_actions WHERE id = ?", id,
    ).toArray()[0];
    if (!row) return undefined;
    // An action that an earlier version prepared has less to show.
    const { meta } = JSON.parse(row.payload) as { meta: Partial<ActionMeta> & Pick<ActionMeta, "title" | "fields"> };
    return { ask: "", actionLabel: "Confirm", changes: [], ...meta, ...this.actionStatus(id), expiresAt: row.expires_at };
  }

  async cancel(id: string, nonce: string): Promise<Outcome<string>> {
    const presented = await sha256(nonce);
    return this.serial(async () => {
      const row = this.pendingRow(id, presented);
      if (!row.ok) return row;
      this.sql.exec("UPDATE pending_actions SET status = 'cancelled', result = ? WHERE id = ?", CANCELLED, id);
      return { ok: true as const, value: CANCELLED };
    });
  }

  async cancelByOwner(id: string): Promise<Outcome<string>> {
    return this.serial(async () => {
      const row = this.pendingRow(id);
      if (!row.ok) return row;
      this.sql.exec("UPDATE pending_actions SET status = 'cancelled', result = ? WHERE id = ?", CANCELLED, id);
      return { ok: true as const, value: CANCELLED };
    });
  }

  private pendingRow(id: string, nonceHash?: string, kind?: ActionKind): Outcome<ActionRow> {
    const row = this.sql.exec<ActionRow>(
      "SELECT kind, payload, nonce_hash, status, result, expires_at FROM pending_actions WHERE id = ?", id,
    ).toArray()[0];
    if (!row) return { ok: false, error: "Unknown action." };
    if (kind && row.kind !== kind) return { ok: false, error: "This confirmation does not belong to this action." };
    if (row.status === "cancelled") return { ok: false, error: "This action was cancelled." };
    if (row.status === "replaced") return { ok: false, error: REPLACED };
    if (row.status !== "pending" && row.status !== "expired") return { ok: false, error: "This action was already confirmed." };
    if (row.status === "expired" || row.expires_at < Date.now()) return { ok: false, error: "The action expired. Ask to prepare it again." };
    if (nonceHash !== undefined && !timingSafeEqual(row.nonce_hash, nonceHash)) return { ok: false, error: "Invalid confirmation code." };
    return { ok: true, value: row };
  }

  // The click on the card. The action leaves 'pending' before Proton is called
  // and never returns to it, so a repeated click or a retry can never send twice.
  async confirm(id: string, kind: ActionKind, nonce: string, options: ConfirmOptions = {}): Promise<Outcome<string>> {
    const presented = await sha256(nonce);
    return this.runConfirm(id, options, presented, kind);
  }

  // Called only by the owner-authenticated /confirm/<id> page (for CLI clients).
  async confirmByOwner(id: string, options: ConfirmOptions = {}): Promise<Outcome<string>> {
    return this.runConfirm(id, options);
  }

  private runConfirm(id: string, options: ConfirmOptions, nonceHash?: string, expectedKind?: ActionKind): Promise<Outcome<string>> {
    return this.serial(async () => {
      const found = this.pendingRow(id, nonceHash, expectedKind);
      if (!found.ok) return found;
      const kind = found.value.kind as ActionKind;
      const stored = JSON.parse(found.value.payload) as StoredPayload;
      let data: unknown = stored.data;
      let edited = false;
      let narrowed = false;

      if (options.keep) {
        if (kind !== "organize") return { ok: false as const, error: "Only messages and threads can be unticked." };
        const { keep } = options;
        const changes = data as Change[];
        const listed = keep.length === changes.length && keep.every((ids, i) => ids.every((x) => changes[i]!.ids.includes(x)));
        if (!listed || !keep.some((ids) => ids.length)) {
          return { ok: false as const, error: "The selection must be a non-empty part of what the card listed." };
        }
        narrowed = keep.some((ids, i) => new Set(ids).size < changes[i]!.ids.length);
        data = changes.map((c, i) => ({ ...c, ids: c.ids.filter((x) => keep[i]!.includes(x)) })).filter((c) => c.ids.length);
      }

      if (options.subject !== undefined || options.body !== undefined) {
        if (kind !== "send" && kind !== "draft") {
          return { ok: false as const, error: "Only e-mails and drafts can be edited on the card." };
        }
        const draft = data as mail.Draft;
        const nextSubject = options.subject !== undefined ? options.subject : draft.subject;
        const nextBody = options.body !== undefined ? options.body : draft.body;
        if (!nextBody.trim()) return { ok: false as const, error: "Message body cannot be empty." };
        if (nextSubject !== draft.subject || nextBody !== draft.body) edited = true;
        data = { ...draft, subject: nextSubject, body: nextBody };
      }

      const saveAsDraft = Boolean(options.saveAsDraft && kind === "send");
      this.sql.exec("UPDATE pending_actions SET status = 'executing' WHERE id = ?", id);
      const progress: Progress = { committed: false, refused: [] };
      try {
        const result = await this.withSession(
          (t) => this.execute(t, kind, data, id, progress, { edited, narrowed, saveAsDraft }),
          () => !progress.committed,
        );
        this.sql.exec("UPDATE pending_actions SET status = 'done', result = ? WHERE id = ?", result, id);
        return { ok: true as const, value: result };
      } catch (error) {
        let message = this.explain(error);
        if (kind === "organize") message = `${stoppedAt(inBatches(data as Change[]), progress.refused)} ${message}`;
        if (kind === "send" && !saveAsDraft) message = `${message.replace(/\.$/, "")}. Check Sent and Drafts in the Proton app before trying again.`;
        this.sql.exec("UPDATE pending_actions SET status = 'failed', result = ? WHERE id = ?", message, id);
        return { ok: false as const, error: message };
      }
    });
  }

  // The result is the short text that stays on the folded card.
  private async execute(
    tokens: Tokens,
    kind: ActionKind,
    data: unknown,
    id: string,
    progress: Progress,
    opts: { edited: boolean; narrowed: boolean; saveAsDraft: boolean },
  ): Promise<string> {
    if (kind === "draft" || opts.saveAsDraft) {
      const draft = data as mail.Draft;
      if (draft.existingDraftId) {
        await mail.updateDraft(tokens, await this.unlocked(tokens), draft.existingDraftId, draft);
        return "updated in Drafts, not sent";
      }
      await mail.saveDraft(tokens, await this.unlocked(tokens), draft);
      return "saved to Drafts, not sent";
    }
    if (kind === "send") {
      const draft = data as mail.Draft;
      await mail.send(
        tokens,
        await this.unlocked(tokens),
        draft,
        async (draftId) => {
          progress.committed = true;
          this.sql.exec("UPDATE pending_actions SET result = ? WHERE id = ?", `draft ${draftId}`, id);
        },
        { edited: opts.edited },
      );
      return draft.sendAt ? `scheduled for ${utc(draft.sendAt)}` : "sent";
    }
    if (kind === "unsubscribe") {
      const target = data as mail.UnsubscribeTarget;
      progress.committed = true;
      return mail.executeUnsubscribe(tokens, await this.unlocked(tokens), target);
    }
    const changes = data as Change[];
    const batches = inBatches(changes);
    // A renewed session goes on from the step that found it expired.
    for (const { scope, ids, step } of batches.flatMap((c) => c.steps.map((step) => ({ ...c, step }))).slice(progress.refused.length)) {
      progress.refused.push((await mail.mutate(tokens, scope, ids, step.mutation)).refused.map((r) => r.id));
    }
    const whole = changes.length === 1 && !opts.narrowed && !progress.refused.flat().length;
    return whole ? changes[0]!.steps.map((s) => s.done).join(", ") : progressOf(batches, progress.refused).done.join("; ");
  }
}

// refused has one list of IDs for each step that ran, in order.
type Progress = { committed: boolean; refused: string[][] };

function toChange(input: ChangeInput, labels: mail.Label[]): Change {
  if (Boolean(input.message_ids?.length) === Boolean(input.thread_ids?.length)) {
    throw new Error("Each change takes either message_ids or thread_ids, not both.");
  }
  const find = (kind: mail.Label["kind"], id: string) => {
    const label = labels.find((l) => l.kind === kind && l.id === id);
    if (!label) throw new Error(`Unknown ${kind}. Use list_folders for the IDs.`);
    return label;
  };
  const steps: Step[] = [];
  const add = (mutation: mail.Mutation, [name, done]: [string, string]) => steps.push({ mutation, name, done });
  if (input.move_to && Object.hasOwn(mail.MOVE_TARGETS, input.move_to)) {
    const target = input.move_to as mail.MoveTarget;
    add({ op: "label", labelId: mail.MOVE_TARGETS[target] }, MOVES[target]);
  } else if (input.move_to) {
    const { id, path } = find("folder", input.move_to);
    add({ op: "label", labelId: id }, [`Move to ${path}`, `moved to ${path}`]);
  }
  if (input.mark) add(mail.MARKS[input.mark], MARKED[input.mark]);
  if (input.add_label) {
    const { id, path } = find("label", input.add_label);
    add({ op: "label", labelId: id }, [`Label ${path}`, `labelled ${path}`]);
  }
  if (input.remove_label) {
    const { id, path } = find("label", input.remove_label);
    add({ op: "unlabel", labelId: id }, [`Remove label ${path}`, `removed from ${path}`]);
  }
  if (!steps.length) throw new Error("Each change needs move_to, mark, add_label or remove_label.");
  return {
    scope: input.thread_ids?.length ? "conversations" : "messages",
    ids: [...new Set(input.thread_ids?.length ? input.thread_ids : input.message_ids)],
    steps,
  };
}

const inBatches = (changes: Change[]): Change[] => changes.flatMap((c) =>
  Array.from({ length: Math.ceil(c.ids.length / BATCH) }, (_, i) => ({ ...c, ids: c.ids.slice(i * BATCH, (i + 1) * BATCH) })));

// Batches in a row that came to the same are one thing to the owner.
type Tally = { scope: mail.Scope; what: string; n: number; no: number };
function tally(list: Tally[], scope: mail.Scope, steps: Step[], n: number, no = 0) {
  const what = steps.map((s) => s.done).join(" and ");
  const last = list.at(-1);
  if (last?.scope === scope && last.what === what) {
    last.n += n;
    last.no += no;
  } else {
    list.push({ scope, what, n, no });
  }
}

function progressOf(batches: Change[], refused: string[][]) {
  const done: Tally[] = [];
  const left: Tally[] = [];
  let first = 0;
  for (const change of batches) {
    const ran = change.steps.slice(0, Math.max(0, refused.length - first));
    const no = new Set(refused.slice(first, first + ran.length).flat()).size;
    if (ran.length) tally(done, change.scope, ran, change.ids.length - no, no);
    if (ran.length < change.steps.length) tally(left, change.scope, change.steps.slice(ran.length), change.ids.length);
    first += change.steps.length;
  }
  const say = ({ scope, what, n, no }: Tally) => `${count(scope, n)} ${what}${no ? ` (${no} refused by Proton)` : ""}`;
  return { done: done.map(say), left: left.map(say) };
}

function stoppedAt(batches: Change[], refused: string[][]): string {
  const { done, left } = progressOf(batches, refused);
  return done.length ? `Done: ${done.join("; ")}. Not done: ${left.join("; ")}.` : "Nothing was changed.";
}

const utc = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
