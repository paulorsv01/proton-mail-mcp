import { DurableObject } from "cloudflare:workers";
import { anonymousSession, APP_VERSION, call, id as protonId, ProtonError, refresh, rememberHumanVerification, revoke, type Tokens, verifyUrl } from "./proton/api";
import { getAddresses, getUser, type Unlocked, unlock } from "./proton/keys";
import * as mail from "./proton/mail";
import { forkCode, fromBase64, openForkPayload, toBase64, unwrapKeyPassword, wrapKeyPassword } from "./proton/sealing";

const ACTION_TTL_MS = 15 * 60 * 1000;
const FORK_LIFE_MS = 9 * 60 * 1000;
const LOCAL_KEY_PATH = "/auth/v4/sessions/local/key";

export type ActionKind = "send" | "draft" | "move" | "mark" | "label";
type Change = { scope: mail.Scope; ids: string[]; mutation: mail.Mutation; summary: string };
type Payloads = { send: mail.Draft; draft: mail.Draft; move: Change; mark: Change; label: Change };

export type Field = { label: string; value: string };
export type Prepared = { actionId: string; nonce: string; expiresAt: number; fields: Field[] };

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
    super("A sessão da Proton não existe ou expirou. Ligue ENROLL_OPEN=1, abra /admin no Worker e escaneie o QR com o app da Proton.");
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
          ? `A Proton pediu verificação humana. Abra ${url}, resolva o captcha e repita o pedido.`
          : "A Proton pediu uma verificação que só pode ser feita no app ou no site da Proton.";
      }
      return `A Proton recusou o pedido (HTTP ${error.status}, código ${error.code}): ${error.message}`;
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
      if (!row) return { state: "failed", reason: "Este QR não existe mais. Recarregue a página." };
      if (row.expires_at < Date.now()) {
        this.sql.exec("DELETE FROM enrollments WHERE id = ?", enrollId);
        return { state: "failed", reason: "O QR expirou. Recarregue a página." };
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
      return refuse(`Esta conta da Proton não é ${this.env.OWNER_EMAIL}. A sessão foi encerrada.`);
    }
    const previous = this.session();
    if (previous && previous.user_id !== user.ID) return refuse("Este servidor já está ligado a outra conta da Proton.");
    const keyPassword = await openForkPayload(forkKey, payload);
    if (!keyPassword) return refuse("O app aprovou sem liberar as chaves. Tente de novo pelo app da Proton no celular.");
    const opened = await unlock(user, addresses, keyPassword);
    const ownRing = [...opened.addresses.values()].find((r) => r.address.Email.toLowerCase() === owner);
    if (!ownRing?.write || ownRing.read.length === 0) {
      const why = opened.skipped.filter((s) => s.owner.toLowerCase() === owner).map((s) => s.reason).join("; ");
      console.log(JSON.stringify({ event: "enroll_keys_failed", skipped: opened.skipped }));
      return refuse(`As chaves de ${this.env.OWNER_EMAIL} não abriram${why ? ` (${why})` : ""}. Nada foi guardado.`);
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
      fields.push({ label: "Anexos", value: "Os anexos do original não vão junto." });
      return this.prepare("send", draft, fields);
    });
  }

  // target is a system folder name or the ID of one of the owner's folders.
  prepareMove(scope: mail.Scope, ids: string[], target: string) {
    return this.run(async (t) => {
      const system = (mail.MOVE_TARGETS as Record<string, string>)[target];
      let labelId = system;
      let name = target;
      if (!labelId) {
        const folder = (await mail.listLabels(t)).find((l) => l.kind === "folder" && l.id === target);
        if (!folder) throw new Error("Pasta desconhecida. Use list_folders para ver os IDs.");
        labelId = folder.id;
        name = folder.path;
      }
      const change: Change = { scope, ids, mutation: { op: "label", labelId }, summary: `movida(s) para ${name}` };
      return this.prepare("move", change, [{ label: "Destino", value: name }, ...(await this.describe(t, scope, ids))]);
    });
  }

  prepareMark(scope: mail.Scope, ids: string[], state: mail.Mark) {
    return this.run(async (t) => {
      const names = { read: "lida", unread: "não lida", starred: "com estrela", unstarred: "sem estrela" } as const;
      const change: Change = { scope, ids, mutation: mail.MARKS[state], summary: `marcada(s) como ${names[state]}` };
      return this.prepare("mark", change, [{ label: "Marcar como", value: names[state] }, ...(await this.describe(t, scope, ids))]);
    });
  }

  prepareLabel(scope: mail.Scope, ids: string[], labelId: string, add: boolean) {
    return this.run(async (t) => {
      const label = (await mail.listLabels(t)).find((l) => l.kind === "label" && l.id === labelId);
      if (!label) throw new Error("Etiqueta desconhecida. Use list_folders para ver os IDs.");
      const change: Change = {
        scope, ids, mutation: { op: add ? "label" : "unlabel", labelId },
        summary: add ? `com a etiqueta ${label.path}` : `sem a etiqueta ${label.path}`,
      };
      const fields = [{ label: add ? "Adicionar etiqueta" : "Remover etiqueta", value: label.path }, ...(await this.describe(t, scope, ids))];
      return this.prepare("label", change, fields);
    });
  }

  // What the card lists. Threads and messages come back with their metadata
  // only; bodies are never fetched for this.
  private async describe(tokens: Tokens, scope: mail.Scope, ids: string[]): Promise<Field[]> {
    const fields: Field[] = [];
    for (const id of ids.slice(0, 10)) {
      if (scope === "conversations") {
        const r = await call<{ Conversation: { Subject: string; NumMessages: number } }>(tokens, "GET", `/mail/v4/conversations/${protonId(id)}`);
        fields.push({ label: "Conversa", value: `${r.Conversation.Subject} (${r.Conversation.NumMessages} mensagens)` });
      } else {
        const r = await call<{ Message: { Subject: string; Sender: { Address: string } } }>(tokens, "GET", `/mail/v4/messages/${protonId(id)}`);
        fields.push({ label: "Mensagem", value: `${r.Message.Sender.Address}: ${r.Message.Subject}` });
      }
    }
    if (ids.length > 10) fields.push({ label: "E mais", value: `${ids.length - 10}` });
    return fields;
  }

  private async prepare<K extends ActionKind>(kind: K, payload: Payloads[K], fields: Field[]): Promise<Prepared> {
    const actionId = crypto.randomUUID();
    const nonce = randomToken();
    const expiresAt = Date.now() + ACTION_TTL_MS;
    this.sql.exec("DELETE FROM pending_actions WHERE status = 'pending' AND expires_at < ?", Date.now());
    this.sql.exec(
      "INSERT INTO pending_actions (id, kind, payload, nonce_hash, status, expires_at) VALUES (?, ?, ?, ?, 'pending', ?)",
      actionId, kind, JSON.stringify(payload), await sha256(nonce), expiresAt,
    );
    return { actionId, nonce, expiresAt, fields };
  }

  // The click on the card. The action leaves 'pending' before Proton is called
  // and never returns to it, so a repeated click or a retry can never send twice.
  async confirm(id: string, kind: ActionKind, nonce: string): Promise<Outcome<string>> {
    const presented = await sha256(nonce);
    return this.serial(async () => {
      const row = this.sql.exec<ActionRow>(
        "SELECT kind, payload, nonce_hash, status, expires_at FROM pending_actions WHERE id = ?", id,
      ).toArray()[0];
      if (!row) return { ok: false as const, error: "Ação desconhecida." };
      if (row.kind !== kind) return { ok: false as const, error: "Esta confirmação não serve para esta ação." };
      if (row.status !== "pending") return { ok: false as const, error: "Esta ação já foi confirmada." };
      if (row.expires_at < Date.now()) return { ok: false as const, error: "A ação expirou. Peça para prepará-la de novo." };
      if (!timingSafeEqual(row.nonce_hash, presented)) return { ok: false as const, error: "Código de confirmação inválido." };
      this.sql.exec("UPDATE pending_actions SET status = 'executing' WHERE id = ?", id);
      try {
        const progress = { committed: false };
        const result = await this.withSession((t) => this.execute(t, kind, row.payload, id, progress), () => !progress.committed);
        this.sql.exec("UPDATE pending_actions SET status = 'done', result = ? WHERE id = ?", result, id);
        return { ok: true as const, value: result };
      } catch (error) {
        const message = this.explain(error);
        this.sql.exec("UPDATE pending_actions SET status = 'failed', result = ? WHERE id = ?", message, id);
        const hint = kind === "send" ? " Confira Enviados e Rascunhos no app da Proton antes de tentar de novo." : "";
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
      return `Enviado para ${sent.recipients} destinatário(s).`;
    }
    if (kind === "draft") {
      const draft = JSON.parse(payload) as Payloads["draft"];
      await mail.saveDraft(tokens, await this.unlocked(tokens), draft);
      return "Rascunho salvo na pasta Rascunhos da Proton.";
    }
    const change = JSON.parse(payload) as Change;
    const r = await mail.mutate(tokens, change.scope, change.ids, change.mutation);
    const noun = change.scope === "conversations" ? "conversa(s)" : "mensagem(ns)";
    return `${r.changed} ${noun} ${change.summary}.${r.refused.length ? ` ${r.refused.length} recusada(s) pela Proton.` : ""}`;
  }
}

function draftFields(from: string, d: mail.Draft): Field[] {
  const fields: Field[] = [{ label: "De", value: from }, { label: "Para", value: d.to.join(", ") }];
  if (d.cc.length) fields.push({ label: "Cc", value: d.cc.join(", ") });
  if (d.bcc.length) fields.push({ label: "Cco", value: d.bcc.join(", ") });
  fields.push({ label: "Assunto", value: d.subject }, { label: "Mensagem", value: d.body });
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
