import { DurableObject } from "cloudflare:workers";
import { anonymousSession, APP_VERSION, call, id as protonId, ProtonError, refresh, rememberHumanVerification, revoke, type Tokens, verifyUrl } from "./proton/api";
import { EVENT_CREATE, EVENT_DELETE, eventsAfter, latestEventId, mustResync } from "./proton/events";
import { getAddresses, getUser, type Unlocked, unlock } from "./proton/keys";
import * as mail from "./proton/mail";
import { forkCode, fromBase64, openForkPayload, toBase64, unwrapKeyPassword, wrapKeyPassword } from "./proton/sealing";

const ACTION_TTL_MS = 15 * 60 * 1000;
const FORK_LIFE_MS = 9 * 60 * 1000;
const LOCAL_KEY_PATH = "/auth/v4/sessions/local/key";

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

export type ActionKind = "send" | "draft" | "move" | "mark" | "label";
type Change = { scope: mail.Scope; ids: string[]; mutation: mail.Mutation; summary: string };
type Payloads = { send: mail.Draft; draft: mail.Draft; move: Change; mark: Change; label: Change };

// long marks a field the card shows as a block of text, such as a message body.
export type Field = { label: string; value: string; long?: boolean };
export type Prepared = { actionId: string; nonce: string; expiresAt: number; title?: string; fields: Field[]; items: mail.CardItem[] };

const CANCELLED = "Cancelled. Nothing was changed.";
const REPLACED = "This card was replaced by a newer one.";
const SYSTEM_NAMES: Record<string, string> = { inbox: "Inbox", archive: "Archive", spam: "Spam", trash: "Trash" };
const count = (scope: mail.Scope, ids: string[]) =>
  `${ids.length} ${scope === "conversations" ? "thread" : "message"}${ids.length === 1 ? "" : "s"}`;

// What an operation reports back. Errors are plain text for the model and the owner.
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

export type EnrollStep =
  | { state: "waiting" }
  | { state: "verify"; url: string }
  | { state: "done"; email: string }
  | { state: "failed"; reason: string };

type SessionRow = { uid: string; access: string; refresh: string; user_id: string; email: string; key_blob: string };
type EnrollRow = { selector: string; fork_key: string; anon: string; expires_at: number };
type ActionRow = { kind: string; payload: string; nonce_hash: string; status: string; expires_at: number };

class NotEnrolled extends Error {
  constructor() {
    super("There is no Proton session, or it expired. Set ENROLL_OPEN=1, open /admin on the Worker and scan the QR code with the Proton app.");
  }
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
    return error instanceof Error ? error.message : "Erro inesperado.";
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

  // ---- Reads that need the keys ----

  folders() {
    return this.run((t) => mail.listLabels(t));
  }

  attachment(messageId: string, attachmentId: string) {
    return this.run(async (t) => mail.attachment(t, await this.unlocked(t), messageId, attachmentId));
  }

  // ---- Prepared actions ----

  prepareNew(input: { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string }, kind: "send" | "draft" = "send") {
    return this.run(async (t) => {
      const keys = await this.unlocked(t);
      const ring = mail.sendingAddress(keys, this.env.OWNER_EMAIL);
      const draft: mail.Draft = {
        addressId: ring.address.ID,
        to: mail.normalizeAddresses(input.to),
        cc: mail.normalizeAddresses(input.cc),
        bcc: mail.normalizeAddresses(input.bcc),
        subject: input.subject,
        body: input.body,
      };
      return this.prepare(kind, draft, draftFields(ring.address.Email, draft));
    });
  }

  prepareReply(parentId: string, body: string, all: boolean, kind: "send" | "draft" = "send") {
    return this.run(async (t) => {
      const keys = await this.unlocked(t);
      const draft = await mail.replyDraft(t, keys, this.env.OWNER_EMAIL, parentId, body, all);
      return this.prepare(kind, draft, draftFields(this.env.OWNER_EMAIL, draft));
    });
  }

  prepareForward(parentId: string, input: { to: string[]; cc: string[]; text: string }) {
    return this.run(async (t) => {
      const keys = await this.unlocked(t);
      const draft = await mail.forwardDraft(t, keys, this.env.OWNER_EMAIL, parentId, input);
      const fields = draftFields(this.env.OWNER_EMAIL, draft);
      fields.push({ label: "Attachments", value: "The original's attachments are not included." });
      return this.prepare("send", draft, fields);
    });
  }

  // target is a system folder name or the ID of one of the owner's folders.
  prepareMove(scope: mail.Scope, ids: string[], target: string) {
    return this.run(async (t) => {
      const system = (mail.MOVE_TARGETS as Record<string, string>)[target];
      let labelId = system;
      let name = SYSTEM_NAMES[target] ?? target;
      if (!labelId) {
        const folder = (await mail.listLabels(t)).find((l) => l.kind === "folder" && l.id === target);
        if (!folder) throw new Error("Unknown folder. Use list_folders for the IDs.");
        labelId = folder.id;
        name = folder.path;
      }
      const change: Change = { scope, ids, mutation: { op: "label", labelId }, summary: `moved to ${name}` };
      return this.prepare("move", change, [], {
        title: `Move ${count(scope, ids)} to ${name}`,
        items: await mail.cardItems(t, scope, ids),
      });
    });
  }

  prepareMark(scope: mail.Scope, ids: string[], state: mail.Mark) {
    return this.run(async (t) => {
      const names = { read: "read", unread: "unread", starred: "starred", unstarred: "unstarred" } as const;
      const change: Change = { scope, ids, mutation: mail.MARKS[state], summary: `marked ${names[state]}` };
      return this.prepare("mark", change, [], {
        title: `Mark ${count(scope, ids)} as ${names[state]}`,
        items: await mail.cardItems(t, scope, ids),
      });
    });
  }

  prepareLabel(scope: mail.Scope, ids: string[], labelId: string, add: boolean) {
    return this.run(async (t) => {
      const label = (await mail.listLabels(t)).find((l) => l.kind === "label" && l.id === labelId);
      if (!label) throw new Error("Unknown label. Use list_folders for the IDs.");
      const change: Change = {
        scope, ids, mutation: { op: add ? "label" : "unlabel", labelId },
        summary: add ? `labelled ${label.path}` : `unlabelled ${label.path}`,
      };
      return this.prepare("label", change, [], {
        title: add ? `Label ${count(scope, ids)} ${label.path}` : `Remove ${label.path} from ${count(scope, ids)}`,
        items: await mail.cardItems(t, scope, ids),
      });
    });
  }

  private async prepare<K extends ActionKind>(
    kind: K, payload: Payloads[K], fields: Field[], extra: { title?: string; items?: mail.CardItem[] } = {},
  ): Promise<Prepared> {
    const actionId = crypto.randomUUID();
    const nonce = randomToken();
    const expiresAt = Date.now() + ACTION_TTL_MS;
    this.sql.exec("DELETE FROM pending_actions WHERE status = 'pending' AND expires_at < ?", Date.now());
    this.sql.exec(
      "INSERT INTO pending_actions (id, kind, payload, nonce_hash, status, expires_at) VALUES (?, ?, ?, ?, 'pending', ?)",
      actionId, kind, JSON.stringify(payload), await sha256(nonce), expiresAt,
    );
    return { actionId, nonce, expiresAt, fields, items: extra.items ?? [], ...(extra.title ? { title: extra.title } : {}) };
  }

  // A newer card that corrects this one: the old action can no longer run.
  replace(oldId: string): void {
    this.sql.exec("UPDATE pending_actions SET status = 'replaced', result = ? WHERE id = ? AND status = 'pending'", REPLACED, oldId);
  }

  // What the card shows when it loads again later in the conversation.
  actionStatus(id: string): { status: string; result: string; expiresAt: number } | undefined {
    const row = this.sql.exec<{ status: string; result: string; expires_at: number }>(
      "SELECT status, result, expires_at FROM pending_actions WHERE id = ?", id,
    ).toArray()[0];
    if (!row) return undefined;
    const status = row.status === "pending" && row.expires_at < Date.now() ? "expired" : row.status;
    return { status, result: row.result, expiresAt: row.expires_at };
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

  private pendingRow(id: string, nonceHash: string, kind?: ActionKind): Outcome<ActionRow> {
    const row = this.sql.exec<ActionRow>(
      "SELECT kind, payload, nonce_hash, status, expires_at FROM pending_actions WHERE id = ?", id,
    ).toArray()[0];
    if (!row) return { ok: false, error: "Unknown action." };
    if (kind && row.kind !== kind) return { ok: false, error: "This confirmation does not belong to this action." };
    if (row.status === "cancelled") return { ok: false, error: "This action was cancelled." };
    if (row.status === "replaced") return { ok: false, error: REPLACED };
    if (row.status !== "pending") return { ok: false, error: "This action was already confirmed." };
    if (row.expires_at < Date.now()) return { ok: false, error: "The action expired. Ask to prepare it again." };
    if (!timingSafeEqual(row.nonce_hash, nonceHash)) return { ok: false, error: "Invalid confirmation code." };
    return { ok: true, value: row };
  }

  // The click on the card. The action leaves 'pending' before Proton is called
  // and never returns to it, so a repeated click or a retry can never send twice.
  // only narrows a move, mark or label to the items the owner kept ticked.
  async confirm(id: string, kind: ActionKind, nonce: string, only?: string[]): Promise<Outcome<string>> {
    const presented = await sha256(nonce);
    return this.serial(async () => {
      const found = this.pendingRow(id, presented, kind);
      if (!found.ok) return found;
      let payload = found.value.payload;
      if (only) {
        if (kind === "send" || kind === "draft") return { ok: false as const, error: "Only moves, marks and labels can be narrowed." };
        const change = JSON.parse(payload) as Change;
        const keep = change.ids.filter((x) => only.includes(x));
        if (keep.length === 0 || keep.length !== new Set(only).size) {
          return { ok: false as const, error: "The selection must be a non-empty part of what the card listed." };
        }
        payload = JSON.stringify({ ...change, ids: keep });
      }
      this.sql.exec("UPDATE pending_actions SET status = 'executing' WHERE id = ?", id);
      try {
        const progress = { committed: false };
        const result = await this.withSession((t) => this.execute(t, kind, payload, id, progress), () => !progress.committed);
        this.sql.exec("UPDATE pending_actions SET status = 'done', result = ? WHERE id = ?", result, id);
        return { ok: true as const, value: result };
      } catch (error) {
        const message = this.explain(error);
        this.sql.exec("UPDATE pending_actions SET status = 'failed', result = ? WHERE id = ?", message, id);
        const hint = kind === "send" ? " Check Sent and Drafts in the Proton app before trying again." : "";
        return { ok: false as const, error: message + hint };
      }
    });
  }

  private async execute(tokens: Tokens, kind: ActionKind, payload: string, id: string, progress: { committed: boolean }): Promise<string> {
    if (kind === "send") {
      const draft = JSON.parse(payload) as Payloads["send"];
      const sent = await mail.send(tokens, await this.unlocked(tokens), draft, async (draftId) => {
        progress.committed = true;
        this.sql.exec("UPDATE pending_actions SET result = ? WHERE id = ?", `rascunho ${draftId}`, id);
      });
      return `Sent to ${sent.recipients} recipient(s).`;
    }
    if (kind === "draft") {
      const draft = JSON.parse(payload) as Payloads["draft"];
      await mail.saveDraft(tokens, await this.unlocked(tokens), draft);
      return "Draft saved in Proton's Drafts folder.";
    }
    const change = JSON.parse(payload) as Change;
    const r = await mail.mutate(tokens, change.scope, change.ids, change.mutation);
    const noun = change.scope === "conversations" ? "thread(s)" : "message(s)";
    return `${r.changed} ${noun} ${change.summary}.${r.refused.length ? ` ${r.refused.length} refused by Proton.` : ""}`;
  }
}

function draftFields(from: string, d: mail.Draft): Field[] {
  const fields: Field[] = [{ label: "From", value: from }, { label: "To", value: d.to.join(", ") }];
  if (d.cc.length) fields.push({ label: "Cc", value: d.cc.join(", ") });
  if (d.bcc.length) fields.push({ label: "Bcc", value: d.bcc.join(", ") });
  fields.push({ label: "Subject", value: d.subject }, { label: "Message", value: d.body, long: true });
  return fields;
}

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
