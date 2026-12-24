import { env } from "cloudflare:workers";
import { evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { decrypt, readKey, readMessage, decryptSessionKeys } from "openpgp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Mailbox } from "../src/mailbox";
import { unlock } from "../src/proton/keys";
import { htmlToText, mimeToText } from "../src/proton/mail";
import { fromBase64, openForkPayload, unwrapKeyPassword, wrapKeyPassword } from "../src/proton/sealing";
import pqPrivate from "./fixtures/postquantum-private.asc";
import pqPublic from "./fixtures/postquantum-public.asc";
import { seal } from "../src/seal";
import { startSession } from "../src/signin";
import { fakeProvider } from "./fake-provider";
import {
  ALIAS_MSG_ID,
  ATT_ID,
  ATTACHMENT_TEXT,
  EXISTING_DRAFT_ID,
  type FakeAccount,
  fakeAccount,
  forkKeyFrom,
  lockedCopy,
  MSG_ID,
  NEWS_LINK_ID,
  NEWS_MAILTO_ID,
  NEWS_ONECLICK_ID,
  THREAD_ID,
} from "./fake-proton";

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("golden vectors from proton-cli v5.6.0", () => {
  it("opens a fork payload sealed by Proton's own WebCrypto code (account/fork/fork_test.go)", async () => {
    const key = fromBase64("AwoRGB8mLTQ7QklQV15lbHN6gYiPlp2kq7K5wMfO1dw=");
    const sealed = "BRAbJjE8R1JdaHN+iZSfqt6mHGnTF0wv2CvRVoV1gK6gun/i10M6vrpRzTr3Lf0tGy69IAQBHmxTMfmx0d+3K3P+7U1Q1hZiBfSi5ScbwC/74RKzgrXiJXjYaHhvcpxIg28=";
    expect(await openForkPayload(key, sealed)).toBe("20ssOkPNuXPd1Q0ROdPTLZ5NpUuCcjO");
  });

  it("wraps and unwraps the key password with the session's client key", async () => {
    const clientKey = crypto.getRandomValues(new Uint8Array(32));
    const blob = await wrapKeyPassword("the-salted-key-password-31-bytes", clientKey);
    expect(blob).not.toContain("salted");
    expect(await unwrapKeyPassword(blob, clientKey)).toBe("the-salted-key-password-31-bytes");
    await expect(unwrapKeyPassword(blob, crypto.getRandomValues(new Uint8Array(32)))).rejects.toThrow();
  });

  it("reads a post-quantum (v6 ML-DSA/ML-KEM) public key", async () => {
    const key = await readKey({ armoredKey: pqPublic });
    expect(key.getFingerprint()).toMatch(/^[0-9a-f]+$/);
  });

  it("unlocks a post-quantum account the way the CLI does", async () => {
    const locked = await lockedCopy(pqPrivate, "kp");
    const user = { ID: "u", Name: "u", Email: "u@proton.me", Keys: [{ ID: "k", PrivateKey: locked, Active: 1, Primary: 1 }] };
    const address = { ID: "a", Email: "u@proton.me", DisplayName: "", Status: 1, Send: 1, Receive: 1, Order: 1, Keys: [{ ID: "ak", PrivateKey: locked, Active: 1, Primary: 1 }] };
    const opened = await unlock(user, [address], "kp");
    expect(opened.addresses.get("a")?.write).toBeDefined();
  });
});

describe("message text", () => {
  it("drops scripts and styles from HTML", () => {
    expect(htmlToText("<style>x{}</style><p>Oi</p><script>alert(1)</script><p>tchau</p>")).toBe("Oi\ntchau");
    expect(htmlToText("<p>Oi\u034f\u00ad\u200b \u00a0</p><p> </p><p> </p><a href=\"https://x.example/z\">Veja</a> <a href=\"javascript:x\">nada</a>")).toBe("Oi\n\nVeja (https://x.example/z) nada");
  });

  it("takes the text part of a MIME body", () => {
    const raw = 'Content-Type: multipart/alternative; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nOl=C3=A1\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>x</p>\r\n--b--\r\n';
    expect(mimeToText(raw).trim()).toBe("Olá");
  });
});

function owner() {
  return env.MAILBOX.get(env.MAILBOX.idFromName("owner"));
}

async function enroll(account: FakeAccount) {
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => account.handler(new Request(input, init)));
  const stub = owner();
  const started = await stub.startEnrollment();
  if (!started.ok) throw new Error(started.error);
  expect(started.value.code).toMatch(/^0:8FJ3K2QP:[A-Za-z0-9+/=]+:Other$/);
  expect(await stub.pollEnrollment(started.value.enrollId)).toEqual({ state: "waiting" });
  account.forkKey = forkKeyFrom(started.value.code);
  account.forkApproved = true;
  return stub.pollEnrollment(started.value.enrollId);
}

describe("Proton session through the Mailbox", () => {
  it("signs in with the QR fork, stores only the wrapped key password and reads mail", async () => {
    const account = await fakeAccount();
    expect(await enroll(account)).toEqual({ state: "done", email: account.email });
    const stored = await runInDurableObject(owner(), (_: Mailbox, state) =>
      state.storage.sql.exec<{ key_blob: string }>("SELECT key_blob FROM session").one(),
    );
    expect(stored.key_blob).not.toContain("20ssOk");

    const found = await owner().search({ folder: "inbox", page: 0, pageSize: 20 });
    expect(found.ok && "messages" in found.value && found.value.messages?.[0]?.subject).toBe("Fatura de novembro");

    const read = await owner().read(MSG_ID);
    expect(read.ok && read.value.body).toBe("Olá\nSegue a fatura.");
    expect(read.ok && read.value.starred).toBe(true);
    expect(read.ok && read.value.reply_to).toEqual(["faturas@example.com"]);
    expect(read.ok && read.value.delivered_to).toBe(account.email);
  });

  it("refuses and revokes a session for any other Proton account", async () => {
    const account = await fakeAccount("someone@proton.me");
    const step = await enroll(account);
    expect(step.state).toBe("failed");
    expect(account.requests.some((r) => r.method === "DELETE" && r.path === "/core/v4/auth")).toBe(true);
    expect(await owner().status()).toEqual({ enrolled: false });
  });

  it("renews an expired access token once and keeps working", async () => {
    const account = await fakeAccount();
    await enroll(account);
    account.expireAccessOnce = true;
    const found = await owner().search({ folder: "inbox", page: 0, pageSize: 20 });
    expect(found.ok).toBe(true);
    expect(account.requests.filter((r) => r.path === "/auth/v4/refresh")).toHaveLength(1);
  });

  it("replies to the Reply-To and Cc, sends once, and each recipient can read it", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const prepared = await owner().prepareReply(MSG_ID, "Recebido, obrigado.", true);
    if (!prepared.ok) throw new Error(prepared.error);
    const fields = Object.fromEntries(prepared.value.fields.map((f) => [f.label, f.value]));
    expect(prepared.value).toMatchObject({ title: "Reply to faturas@example.com and 1 more", ask: "Send it?" });
    expect(fields.To).toBe("faturas@example.com");
    expect(fields.Cc).toBe("friend@proton.me");
    expect(prepared.value.draft?.subject).toBe("Re: Fatura de novembro");
    expect(account.sent.draft).toBeUndefined();

    const wrong = await owner().confirm(prepared.value.actionId, "send", "x".repeat(43));
    expect(wrong.ok).toBe(false);
    const sent = await owner().confirm(prepared.value.actionId, "send", prepared.value.nonce);
    expect(sent).toEqual({ ok: true, value: "sent" });
    const again = await owner().confirm(prepared.value.actionId, "send", prepared.value.nonce);
    expect(again).toEqual({ ok: false, error: "This action was already confirmed." });

    const [pkg] = account.sent.packages as {
      Type: number; Body: string; BodyKey: { Key: string; Algorithm: string };
      Addresses: Record<string, { Type: number; BodyKeyPacket?: string }>;
    }[];
    expect(pkg!.Type).toBe(1 | 4);
    expect(pkg!.Addresses["faturas@example.com"]).toEqual({ Type: 4, Signature: 0 });

    // The Proton recipient: their key packet plus the shared body.
    const internal = pkg!.Addresses["friend@proton.me"]!;
    const joined = new Uint8Array([...fromBase64(internal.BodyKeyPacket!), ...fromBase64(pkg!.Body)]);
    const forFriend = await decrypt({ message: await readMessage({ binaryMessage: joined }), decryptionKeys: account.friendKey });
    expect(forFriend.data).toContain("Recebido, obrigado.");
    expect(forFriend.data).toContain("> Olá");

    // The plain recipient: Proton gets the session key and decrypts for them.
    const cleartext = await decrypt({
      message: await readMessage({ binaryMessage: fromBase64(pkg!.Body) }),
      sessionKeys: { data: fromBase64(pkg!.BodyKey.Key), algorithm: pkg!.BodyKey.Algorithm as "aes256" },
      verificationKeys: account.addressKey.toPublic(),
      expectSigned: true,
    });
    expect(cleartext.data).toContain("Recebido, obrigado.");

    // The draft is stored encrypted to the sender.
    const draft = (account.sent.draft as { Message: { Body: string } }).Message;
    const keys = await decryptSessionKeys({ message: await readMessage({ armoredMessage: draft.Body }), decryptionKeys: account.addressKey });
    expect(keys.length).toBeGreaterThan(0);
  });

  it("moves to trash and marks read only after the click", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const move = await owner().prepareOrganize([{ message_ids: [MSG_ID], move_to: "trash" }]);
    if (!move.ok) throw new Error(move.error);
    expect(account.requests.some((r) => r.path === "/mail/v4/messages/label")).toBe(false);
    expect(await owner().confirm(move.value.actionId, "send", move.value.nonce)).toEqual({ ok: false, error: "This confirmation does not belong to this action." });
    expect(await owner().confirm(move.value.actionId, "organize", move.value.nonce)).toEqual({ ok: true, value: "moved to Trash" });
    const label = account.requests.find((r) => r.path === "/mail/v4/messages/label");
    expect(label?.body).toEqual({ LabelID: "3", IDs: [MSG_ID] });
  });
});

describe("through the MCP tools the clients call", () => {
  async function connectTools() {
    const { Client } = await import("@modelcontextprotocol/client");
    const { InMemoryTransport } = await import("@modelcontextprotocol/server");
    const { createServer } = await import("../src/mcp");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    type Result = { content: { text: string }[]; structuredContent?: Record<string, unknown>; _meta?: Record<string, unknown>; isError?: boolean };
    return (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<Result>;
  }

  it("searches, reads, prepares a reply, and sends only with the nonce from _meta", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const call = await connectTools();
    const found = await call("search_mail", { folder: "inbox", keyword: "fatura" });
    expect(found.isError).toBeFalsy();
    expect(JSON.parse(found.content[0]!.text).messages[0].message_id).toBe(MSG_ID);

    const read = await call("read_mail", { message_id: MSG_ID });
    expect(JSON.parse(read.content[0]!.text).body).toBe("Olá\nSegue a fatura.");

    const prepared = await call("prepare_reply", { message_id: MSG_ID, body: "Pago." });
    expect(prepared.isError).toBeFalsy();
    const nonce = prepared._meta?.["proton-mail/nonce"] as string;
    const actionId = prepared.structuredContent?.actionId as string;
    expect(prepared.content[0]!.text).not.toContain(nonce);
    expect(prepared.content[0]!.text).toContain(`/confirm/${actionId}`);
    expect(prepared.structuredContent?.confirmTool).toBe("confirm_send");
    expect(account.sent.packages).toBeUndefined();

    const sent = await call("confirm_send", { actionId, nonce });
    expect(sent.content[0]!.text).toBe("sent");
    expect(account.sent.packages).toHaveLength(1);
  });

  it("prepares a draft with a private code and saves only after confirmation", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const call = await connectTools();
    const draft = await call("prepare_draft", { to: ["friend@example.com"], subject: "Idea", body: "Preview" });
    const id = draft.structuredContent?.actionId;
    const code = draft._meta?.["proton-mail/nonce"] as string;
    expect(code).toEqual(expect.any(String));
    expect(draft.structuredContent).toMatchObject({
      title: "Draft to friend@example.com", confirmTool: "confirm_draft", draft: { subject: "Idea", body: "Preview" },
    });
    expect(draft.content[0]!.text).toContain(new URL("/confirm/" + id, env.MCP_RESOURCE).href);
    expect(JSON.stringify([draft.content, draft.structuredContent])).not.toContain(code);
    const status = async () => JSON.parse((await call("action_status", { actionId: id })).content[0]!.text);
    expect(await status()).toEqual({ status: "pending", result: "" });
    expect((await call("confirm_draft", { actionId: id })).isError).toBe(true);
    expect(account.sent.drafts).toBeUndefined();
    const saved = await call("confirm_draft", { actionId: id, nonce: code });
    expect(saved.content[0]!.text).toBe("saved to Drafts, not sent");
    expect(await status()).toMatchObject({ status: "done", result: saved.content[0]!.text });
    expect(account.sent.drafts).toBe(1);
    expect(account.sent.packages).toBeUndefined();
  });

  it("refuses enrollment when the owner's address key does not open, and says why", async () => {
    const account = await fakeAccount();
    account.breakAddressToken = true;
    const step = await enroll(account);
    expect(step.state).toBe("failed");
    expect(step.state === "failed" && step.reason).toContain("token");
    expect(await owner().status()).toEqual({ enrolled: false });
  });
});

const signedInCookie = async () => (await startSession(env)).split(";")[0]!;

describe("connecting a client", () => {
  async function authorizeFlow(redirect: string, clientName: string) {
    const { exports } = await import("cloudflare:workers");
    const base = new URL(env.MCP_RESOURCE).origin;
    const registered = await exports.default.fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: clientName, redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
    });
    const { client_id } = (await registered.json()) as { client_id: string };
    const query = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: redirect, state: "s1",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", resource: env.MCP_RESOURCE,
    });
    const approve = async (session?: string) => {
      const owner = await signedInCookie();
      const consent = await exports.default.fetch(`${base}/authorize?${query}`, { headers: { Cookie: owner } });
      const consentCookie = consent.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
      const page = await consent.text();
      expect(page).not.toContain("<svg");
      const handle = /name="handle" value="([^"]+)"/.exec(page)![1]!;
      return exports.default.fetch(`${base}/authorize?${query}`, {
        method: "POST", redirect: "manual", headers: { Cookie: `${session ?? owner}; ${consentCookie}` },
        body: new URLSearchParams({ handle, decision: "approve" }),
      });
    };
    return { approve, client_id };
  }

  it("delivers a draft card and its browser fallback through the authenticated HTTP entry point", async () => {
    const { exports } = await import("cloudflare:workers");
    const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
    const { CARD_URI } = await import("../src/card");
    const redirect = "http://127.0.0.1:43210/callback";
    const { approve, client_id } = await authorizeFlow(redirect, "Local test client");
    const ok = await approve();
    const code = new URL(ok.headers.get("Location")!).searchParams.get("code")!;
    const response = await exports.default.fetch(new URL("/oauth/token", env.MCP_RESOURCE).href, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id, code, redirect_uri: redirect, resource: env.MCP_RESOURCE,
        code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", // RFC 7636 Appendix B
      }),
    });
    expect(response.status).toBe(200);
    const { access_token } = await response.json<{ access_token: string }>();
    const account = await fakeAccount();
    await enroll(account);
    const client = new Client({ name: "local", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(env.MCP_RESOURCE), {
      requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
      fetch: (input, init) => exports.default.fetch(new Request(input, init)),
    });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.find((t) => t.name === "prepare_draft")?._meta?.ui).toMatchObject({ resourceUri: CARD_URI });
      const resource = await client.readResource({ uri: CARD_URI });
      expect(resource.contents[0]).toMatchObject({ mimeType: "text/html;profile=mcp-app", text: expect.stringContaining("app.ontoolresult") });
      const draft = await client.callTool({ name: "prepare_draft", arguments: { body: "Test preview", to: ["team@example.com"] } });
      expect(draft.structuredContent).toMatchObject({ confirmTool: "confirm_draft", actionLabel: "Save draft" });
      const { actionId } = draft.structuredContent as { actionId: string };
      const url = new URL("/confirm/" + actionId, env.MCP_RESOURCE).href;
      expect(draft.content[0]).toMatchObject({ text: expect.stringContaining(`[Review in browser](${url})`) });
      const cookie = await signedInCookie();
      const preview = await (await exports.default.fetch(url, { headers: { Cookie: cookie } })).text();
      expect(preview).toContain('value="confirm">Save draft</button>');
      expect(preview).not.toContain("Send it?");
      expect(account.sent.draft).toBeUndefined();
      const csrf = /name="csrf" value="([^"]+)"/.exec(preview)![1]!;
      const saved = await exports.default.fetch(url, {
        method: "POST", headers: { Cookie: cookie }, body: new URLSearchParams({ csrf, decision: "confirm" }),
      });
      expect(saved.status).toBe(200);
      expect(await saved.text()).toContain("saved to Drafts, not sent");
      expect(account.sent.drafts).toBe(1);
      expect(account.sent.packages).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  it("hands claude.ai an authorization code only for the signed-in owner, without any Proton step", async () => {
    const redirect = "https://claude.ai/api/mcp/auth_callback";
    const { approve } = await authorizeFlow(redirect, "Claude");
    expect((await approve("__Host-owner=forged")).status).toBe(403);
    const ok = await approve();
    expect(ok.status).toBe(302);
    const location = new URL(ok.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe(redirect);
    expect(location.searchParams.get("code")).toBeTruthy();
  });

  it("allows loopback OAuth redirects for Claude Code and Codex CLI", async () => {
    const redirect = "http://127.0.0.1:43210/callback";
    const { approve } = await authorizeFlow(redirect, "Codex CLI");
    const ok = await approve();
    expect(ok.status).toBe(302);
    const location = new URL(ok.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe(redirect);
    expect(location.searchParams.get("code")).toBeTruthy();
  });
});

describe("web confirmation page (/confirm/<id>) for CLI clients", () => {
  it("hides action details until the owner signs in, then lets the owner edit and confirm", async () => {
    const { exports } = await import("cloudflare:workers");
    const base = new URL(env.MCP_RESOURCE).origin;
    const account = await fakeAccount();
    await enroll(account);

    const prepared = await owner().prepareNew({ to: ["friend@proton.me"], cc: [], bcc: [], subject: "Assunto", body: "Corpo original" });
    if (!prepared.ok) throw new Error(prepared.error);
    const url = `${base}/confirm/${prepared.value.actionId}`;

    // A stranger is sent to sign in, and learns nothing about the action.
    const provider = fakeProvider(env.OWNER_ID);
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      String(input).startsWith(env.OIDC_ISSUER) ? provider.fetcher(input, init) : account.handler(new Request(input, init)),
    );
    const locked = await exports.default.fetch(url, { redirect: "manual" });
    expect(locked.headers.get("Location")).toContain(env.OIDC_ISSUER);
    expect(await locked.text()).toBe("");
    const unsigned = await exports.default.fetch(url, { method: "POST", body: new URLSearchParams({ decision: "confirm" }) });
    expect(unsigned.status).toBe(403);

    const cookie = await signedInCookie();
    // Now the owner sees the action with a CSRF token.
    const previewRes = await exports.default.fetch(url, { headers: { Cookie: cookie } });
    expect(previewRes.status).toBe(200);
    const previewHtml = await previewRes.text();
    expect(previewHtml).toContain("Corpo original");
    const csrf = /name="csrf" value="([^"]+)"/.exec(previewHtml)![1]!;

    // Submitting with an invalid CSRF is refused.
    const badCsrf = await exports.default.fetch(url, {
      method: "POST",
      headers: { Cookie: cookie },
      body: new URLSearchParams({ csrf: await seal("form", "another-action", 60_000), decision: "confirm" }),
    });
    expect(badCsrf.status).toBe(403);

    // Owner edits the body and confirms.
    const confirmed = await exports.default.fetch(url, {
      method: "POST",
      headers: { Cookie: cookie },
      body: new URLSearchParams({ csrf, decision: "confirm", subject: "Assunto editado", body: "Corpo editado" }),
    });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.text()).toContain(">sent<");
    expect((account.sent.draft as { Message: { Subject: string } }).Message.Subject).toBe("Assunto editado");
  });
});

describe("web confirmation page for a triage", () => {
  it("changes only what stays ticked", async () => {
    const { exports } = await import("cloudflare:workers");
    const account = await fakeAccount();
    await enroll(account);
    const prepared = await owner().prepareOrganize([
      { message_ids: [MSG_ID, ALIAS_MSG_ID], move_to: "archive" },
      { message_ids: [MSG_ID], mark: "starred" },
    ]);
    if (!prepared.ok) throw new Error(prepared.error);
    const url = new URL(`/confirm/${prepared.value.actionId}`, env.MCP_RESOURCE).href;
    const headers = { Cookie: await signedInCookie() };
    const html = await (await exports.default.fetch(url, { headers })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    expect([...html.matchAll(/name="keep" value="([^"]+)"/g)].map((m) => m[1])).toEqual([`0:${MSG_ID}`, `0:${ALIAS_MSG_ID}`, `1:${MSG_ID}`]);
    const body = new URLSearchParams([["csrf", csrf], ["decision", "confirm"], ["keep", `0:${ALIAS_MSG_ID}`], ["keep", `1:${MSG_ID}`]]);
    const done = await exports.default.fetch(url, { method: "POST", headers, body });
    expect(await done.text()).toContain("1 message archived; 1 message starred");
    const again = await exports.default.fetch(url, { method: "POST", headers, body });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("already confirmed");
  });
});

describe("/admin, the Proton sign-in", () => {
  const base = () => new URL(env.MCP_RESOURCE).origin;

  it("does not exist unless ENROLL_OPEN is 1", async () => {
    const { exports } = await import("cloudflare:workers");
    expect((await exports.default.fetch(`${base()}/admin`)).status).toBe(404);
    expect((await exports.default.fetch(`${base()}/admin/enroll`, { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("when open, needs the owner, shows the QR and finishes the sign-in", async () => {
    const { defaultHandler } = await import("../src/auth");
    const open = { ...env, ENROLL_OPEN: "1" } as Parameters<typeof defaultHandler.fetch>[1];
    const account = await fakeAccount();
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => account.handler(new Request(input, init)));
    const post = (path: string, headers: Record<string, string>, body?: string) =>
      defaultHandler.fetch(new Request(`${base()}${path}`, { method: "POST", body, headers }), open);
    const Cookie = await signedInCookie();

    expect((await post("/admin", { Origin: base() })).status).toBe(403);
    expect((await post("/admin", { Cookie, Origin: "https://sibling.example.com" })).status).toBe(403);
    expect(account.requests).toHaveLength(0);

    const html = await (await post("/admin", { Cookie, Origin: base() })).text();
    expect(html).toContain("<svg");
    const enrollId = /enrollId: "([^"]+)"/.exec(html)![1]!;
    const poll = async () => (await post("/admin/enroll", { "Content-Type": "application/json" }, JSON.stringify({ enrollId }))).json();
    expect(await poll()).toEqual({ state: "waiting" });

    const row = await runInDurableObject(owner(), (_: Mailbox, state) =>
      state.storage.sql.exec<{ fork_key: string }>("SELECT fork_key FROM enrollments").one(),
    );
    account.forkKey = fromBase64(row.fork_key);
    account.forkApproved = true;
    expect(await poll()).toEqual({ state: "done", email: account.email });
    expect(await owner().status()).toEqual({ enrolled: true, email: account.email });
  });
});

describe("sending when the token expires halfway", () => {
  it("does not create a second draft or send twice", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const p = await owner().prepareNew({ to: ["friend@proton.me"], cc: [], bcc: [], subject: "Oi", body: "Teste" });
    if (!p.ok) throw new Error(p.error);
    account.expireOnRoute = "POST /mail/v4/messages/draft-1";
    const sent = await owner().confirm(p.value.actionId, "send", p.value.nonce);
    expect(sent.ok).toBe(false);
    expect(sent.ok === false && sent.error).toContain("Check Sent and Drafts");
    expect(account.sent.drafts).toBe(1);
    expect(account.sent.packages).toBeUndefined();
  });

  it("retries a send whose first call was refused before anything was created", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const p = await owner().prepareNew({ to: ["friend@proton.me"], cc: [], bcc: [], subject: "Oi", body: "Teste" });
    if (!p.ok) throw new Error(p.error);
    account.expireOnRoute = "GET /mail/v4/settings";
    expect(await owner().confirm(p.value.actionId, "send", p.value.nonce)).toEqual({ ok: true, value: "sent" });
    expect(account.sent.drafts).toBe(1);
  });
});

describe("folders, labels, stars, threads, forwarding, attachments, contacts, aliases, drafts, schedule and unsubscribe", () => {
  async function tools() {
    const { Client } = await import("@modelcontextprotocol/client");
    const { InMemoryTransport } = await import("@modelcontextprotocol/server");
    const { createServer } = await import("../src/mcp");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    type Result = {
      content: { type: string; text?: string; data?: string; resource?: { blob: string; mimeType: string } }[];
      structuredContent?: Record<string, unknown>; _meta?: Record<string, unknown>; isError?: boolean;
    };
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<Result>;
    const confirm = async (prepared: Result, extra: Record<string, unknown> = {}) => {
      expect(prepared.isError, prepared.content[0]?.text).toBeFalsy();
      return call(prepared.structuredContent!.confirmTool as string, {
        actionId: prepared.structuredContent!.actionId,
        nonce: prepared._meta!["proton-mail/nonce"],
        ...extra,
      });
    };
    return { call, confirm };
  }

  it("lists folders and labels with counts, moves a thread to a folder and marks it read, and labels a message", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const { call, confirm } = await tools();
    const overview = JSON.parse((await call("list_folders")).content[0]!.text!);
    expect(overview.system.find((s: { name: string }) => s.name === "inbox")).toEqual({ id: "0", name: "inbox", unread: 5, total: 5 });
    expect(overview.folders).toEqual([{ id: "folder-faturas", name: "Faturas", path: "Faturas", kind: "folder", unread: 1, total: 3 }]);
    expect(overview.labels).toEqual([{ id: "label-urgente", name: "Urgente", path: "Urgente", kind: "label", unread: 2, total: 2 }]);

    const moved = await confirm(await call("prepare_organize", { changes: [{ thread_ids: [THREAD_ID], move_to: "folder-faturas", mark: "read" }] }));
    expect(moved.content[0]!.text).toBe("moved to Faturas, marked as read");
    expect(account.requests.find((r) => r.path === "/mail/v4/conversations/label")?.body).toEqual({ LabelID: "folder-faturas", IDs: [THREAD_ID] });
    expect(account.requests.find((r) => r.path === "/mail/v4/conversations/read")?.body).toEqual({ IDs: [THREAD_ID] });

    const labelled = await confirm(await call("prepare_organize", { changes: [{ message_ids: [MSG_ID], add_label: "label-urgente" }] }));
    expect(labelled.content[0]!.text).toBe("labelled Urgente");

    for (const [change, reason] of [
      [{ message_ids: [MSG_ID], move_to: "label-urgente" }, "Unknown folder"],
      [{ message_ids: [MSG_ID], add_label: "folder-faturas" }, "Unknown label"],
      [{ message_ids: [MSG_ID], thread_ids: [THREAD_ID], mark: "read" }, "either message_ids or thread_ids"],
      [{ message_ids: [MSG_ID] }, "needs move_to, mark"],
    ] as const) {
      const refused = await call("prepare_organize", { changes: [change] });
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain(reason);
    }
  });

  it("searches conversations and filters by has_attachments", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const { call } = await tools();
    const res = JSON.parse((await call("search_mail", { folder: "inbox", group_by: "threads", has_attachments: true })).content[0]!.text!);
    expect(res.threads).toHaveLength(1);
    expect(res.threads[0]).toMatchObject({ thread_id: THREAD_ID, messages: 2, unread_count: 1, starred: true, attachments: 1 });
    expect(account.requests.some((r) => r.path.startsWith("/mail/v4/conversations?") && r.path.includes("Attachments=1"))).toBe(true);
  });

  it("searches contacts by name or e-mail ordered by recency", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const { call } = await tools();
    const all = JSON.parse((await call("search_contacts")).content[0]!.text!);
    expect(all.contacts.map((c: { email: string }) => c.email)).toEqual(["maria@example.com", "friend@proton.me"]);
    const filtered = JSON.parse((await call("search_contacts", { query: "maria" })).content[0]!.text!);
    expect(filtered.contacts).toHaveLength(1);
    expect(filtered.contacts[0].name).toBe("Maria Silva");
  });

  it("stars and unstars, and marks a whole thread unread within All Mail", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const { call, confirm } = await tools();
    await confirm(await call("prepare_organize", { changes: [{ message_ids: [MSG_ID], mark: "starred" }] }));
    expect(account.requests.find((r) => r.path === "/mail/v4/messages/label")?.body).toEqual({ LabelID: "10", IDs: [MSG_ID] });
    await confirm(await call("prepare_organize", { changes: [{ message_ids: [MSG_ID], mark: "unstarred" }] }));
    expect(account.requests.find((r) => r.path === "/mail/v4/messages/unlabel")?.body).toEqual({ LabelID: "10", IDs: [MSG_ID] });
    await confirm(await call("prepare_organize", { changes: [{ thread_ids: [THREAD_ID], mark: "unread" }] }));
    expect(account.requests.find((r) => r.path === "/mail/v4/conversations/unread")?.body).toEqual({ LabelID: "5", IDs: [THREAD_ID] });
  });

  it("replies automatically from the receiving alias and accepts an explicit from alias on new e-mails", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const { call, confirm } = await tools();

    const readAlias = JSON.parse((await call("read_mail", { message_id: ALIAS_MSG_ID })).content[0]!.text!);
    expect(readAlias.delivered_to).toBe("alias@proton.me");

    const reply = await call("prepare_reply", { message_id: ALIAS_MSG_ID, body: "Respondendo pelo alias." });
    const replyFields = Object.fromEntries((reply.structuredContent!.fields as { label: string; value: string }[]).map((f) => [f.label, f.value]));
    expect(replyFields.From).toBe("alias@proton.me");
    expect((await confirm(reply)).content[0]!.text).toBe("sent");
    expect((account.sent.draft as { Message: { AddressID: string; Sender: { Address: string } } }).Message).toMatchObject({
      AddressID: "addr-0",
      Sender: { Address: "alias@proton.me" },
    });

    const badFrom = await call("prepare_send", { to: ["friend@proton.me"], subject: "Oi", body: "Oi", from: "other@example.com" });
    expect(badFrom.isError).toBe(true);
  });

  it("forwards with carried attachments by default, and omits them when include_attachments is false", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const { call, confirm } = await tools();

    const withAtt = await call("prepare_forward", { message_id: MSG_ID, to: ["friend@proton.me", "ext@example.com"], note: "Olha isso." });
    const fields = Object.fromEntries((withAtt.structuredContent!.fields as { label: string; value: string }[]).map((f) => [f.label, f.value]));
    expect(fields.From).toBe(account.email);
    expect(fields.Attachments).toBe("fatura.pdf (1 KB)");
    expect(withAtt.structuredContent?.draft).toMatchObject({ subject: "Fwd: Fatura de novembro" });
    expect((withAtt.structuredContent?.draft as { body: string }).body).toMatch(/^Olha isso\.\n\n------- Forwarded Message -------\nFrom: Loja <loja@example.com>/);
    expect((await confirm(withAtt)).content[0]!.text).toBe("sent");

    const draft = account.sent.draft as { Message: { Sender: { Address: string } }; ParentID: string; Action: number; AttachmentKeyPackets?: Record<string, string> };
    expect(draft).toMatchObject({ ParentID: MSG_ID, Action: 2, Message: { Sender: { Address: account.email } } });
    expect(Object.keys(draft.AttachmentKeyPackets ?? {})).toEqual([ATT_ID]);

    const [pkg] = account.sent.packages as {
      Addresses: Record<string, { AttachmentKeyPackets?: Record<string, string> }>;
      AttachmentKeys?: Record<string, { Key: string; Algorithm: string }>;
    }[];
    const copiedId = `copied-${ATT_ID.slice(0, 8)}`;
    expect(pkg!.Addresses["friend@proton.me"]?.AttachmentKeyPackets?.[copiedId]).toBeTruthy();
    expect(pkg!.AttachmentKeys?.[copiedId]?.Key).toBeTruthy();

    const noAtt = await call("prepare_forward", { message_id: MSG_ID, to: ["friend@proton.me"], note: "Sem anexo.", include_attachments: false });
    const noAttFields = Object.fromEntries((noAtt.structuredContent!.fields as { label: string; value: string }[]).map((f) => [f.label, f.value]));
    expect(noAttFields.Attachments).toContain("not included");
  });

  it("schedules delivery with send_at and updates or sends an existing draft", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const { call, confirm } = await tools();

    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const sched = await call("prepare_send", { to: ["friend@proton.me"], subject: "Amanhã", body: "Agendado.", send_at: futureIso });
    const schedResult = await confirm(sched);
    expect(schedResult.content[0]!.text).toBe(`scheduled for ${futureIso.slice(0, 16).replace("T", " ")} UTC`);
    expect(account.sent.deliveryTime).toBe(Math.floor(Date.parse(futureIso) / 1000));

    // Past send_at is refused.
    const past = await call("prepare_send", { to: ["friend@proton.me"], subject: "Passado", body: "Não.", send_at: "2020-01-01T00:00:00Z" });
    expect(past.isError).toBe(true);

    // Update an existing draft.
    const upd = await call("prepare_update_draft", { message_id: EXISTING_DRAFT_ID, body: "Texto atualizado." });
    expect((await confirm(upd)).content[0]!.text).toBe("updated in Drafts, not sent");
    expect(account.requests.some((r) => r.method === "PUT" && r.path === `/mail/v4/messages/${EXISTING_DRAFT_ID}`)).toBe(true);

    // Refuses updating a non-draft.
    expect((await call("prepare_update_draft", { message_id: MSG_ID, body: "Nope" })).isError).toBe(true);

    // Send an existing draft (with its existing attachment) and allow editing on the card.
    const sendExisting = await call("prepare_send_draft", { message_id: EXISTING_DRAFT_ID });
    const sendFields = Object.fromEntries((sendExisting.structuredContent!.fields as { label: string; value: string }[]).map((f) => [f.label, f.value]));
    expect(sendFields.Attachments).toBe("fatura.pdf (1 KB)");
    expect((await confirm(sendExisting, { body: "Editado no cartão." })).content[0]!.text).toBe("sent");
    expect(account.sent.sentId).toBe(EXISTING_DRAFT_ID);
  });

  it("unsubscribes via one-click or mailto after card confirmation, and reports web links safely", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const { call, confirm } = await tools();

    const readOneClick = JSON.parse((await call("read_mail", { message_id: NEWS_ONECLICK_ID })).content[0]!.text!);
    expect(readOneClick.unsubscribe).toEqual({ method: "one-click" });

    const oneClick = await call("prepare_unsubscribe", { message_id: NEWS_ONECLICK_ID });
    expect(account.unsubscribed).toEqual([]);
    expect((await confirm(oneClick)).content[0]!.text).toBe("unsubscribed");
    expect(account.unsubscribed).toContain(NEWS_ONECLICK_ID);

    const mailto = await call("prepare_unsubscribe", { message_id: NEWS_MAILTO_ID });
    expect((await confirm(mailto)).content[0]!.text).toContain("leave@mail.example");
    expect(account.unsubscribed).toContain(NEWS_MAILTO_ID);
    expect((account.sent.draft as { Message: { AddressID: string } }).Message.AddressID).toBe("addr-0");

    const webOnly = await call("prepare_unsubscribe", { message_id: NEWS_LINK_ID });
    expect(webOnly.isError).toBe(true);
    expect(webOnly.content[0]!.text).toContain("https://list.example/unsubscribe?id=123");
  });

  it("lists attachments on read_mail and returns a decrypted attachment as a file", async () => {
    const account = await fakeAccount();
    await enroll(account);
    const { call } = await tools();
    const read = JSON.parse((await call("read_mail", { message_id: MSG_ID })).content[0]!.text!);
    expect(read.attachment_list).toEqual([{ id: ATT_ID, name: "fatura.pdf", type: "application/pdf", kb: 1 }]);
    const file = await call("get_attachment", { message_id: MSG_ID, attachment_id: ATT_ID });
    expect(file.isError).toBeFalsy();
    const resource = file.content[1]!.resource!;
    expect(resource.mimeType).toBe("application/pdf");
    expect(new TextDecoder().decode(fromBase64(resource.blob))).toBe(ATTACHMENT_TEXT);
  });
});

describe("the watcher and whats_new", () => {
  const NEW_ID = `${"Nw4tH8eR2wQ6zP1m".repeat(5)}cV7bN0==`;
  const DRAFT_ID = `${"Dr9fT3aK7lM5nB2x".repeat(5)}yU8iO1==`;

  async function whatsNew(args: Record<string, unknown> = {}) {
    const { Client } = await import("@modelcontextprotocol/client");
    const { InMemoryTransport } = await import("@modelcontextprotocol/server");
    const { createServer } = await import("../src/mcp");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    const result = (await client.callTool({ name: "whats_new", arguments: args })) as { content: { text: string }[]; isError?: boolean };
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    return JSON.parse(result.content[0]!.text) as {
      cursor: string; has_more: boolean;
      messages: { message_id: string; from: string; subject: string; unread: boolean; in_inbox: boolean }[];
      watcher: { state: string; last_check: string | null; warning?: string };
    };
  }

  const alarmAt = () => runInDurableObject(owner(), (_: Mailbox, state) => state.storage.getAlarm());

  it("starts watching at sign-in, and the first check does not report the mail already there", async () => {
    expect(await alarmAt()).toBeNull();
    const account = await fakeAccount();
    await enroll(account);
    account.deliver(DRAFT_ID, { subject: "Antes", from: "old@example.com", labels: ["0", "5"] });
    expect(await alarmAt()).not.toBeNull();
    expect(await runDurableObjectAlarm(owner())).toBe(true);
    const first = await whatsNew();
    expect(first.messages).toEqual([]);
    expect(first.watcher.state).toBe("ok");
    expect(account.requests.some((r) => r.path === "/core/v4/events/latest")).toBe(true);
  });

  it("reports an Inbox arrival once per cursor, never a draft, and drops it once read", async () => {
    const account = await fakeAccount();
    await enroll(account);
    await runDurableObjectAlarm(owner());
    account.deliver(NEW_ID, { subject: "Reunião amanhã", from: "ana@example.com", labels: ["0", "5"] });
    account.deliver(DRAFT_ID, { subject: "Rascunho", from: account.email, labels: ["1", "8", "5"] });
    await runDurableObjectAlarm(owner());

    const fresh = await whatsNew();
    expect(fresh.messages.map((m) => [m.message_id, m.from, m.subject, m.unread, m.in_inbox])).toEqual([
      [NEW_ID, "ana@example.com", "Reunião amanhã", true, true],
    ]);
    expect((await whatsNew({ since: fresh.cursor })).messages).toEqual([]);
    expect((await whatsNew({ since: "0" })).messages.map((m) => m.message_id)).toEqual([NEW_ID]);

    account.setUnread(NEW_ID, false);
    expect((await whatsNew()).messages).toEqual([]);
    expect((await whatsNew({ since: "0", include_read: true })).messages[0]).toMatchObject({ message_id: NEW_ID, unread: false });

    const stored = await runInDurableObject(owner(), (_: Mailbox, state) =>
      state.storage.sql.exec("SELECT * FROM arrivals").toArray());
    expect(Object.keys(stored[0]!).sort()).toEqual(["message_id", "seen_at", "seq"]);
  });

  it("keeps watching after a failed check and says the list may be incomplete", async () => {
    const account = await fakeAccount();
    await enroll(account);
    await runDurableObjectAlarm(owner());
    account.eventsFailing = true;
    await runDurableObjectAlarm(owner());
    expect(await alarmAt()).not.toBeNull();
    const status = await whatsNew();
    expect(status.watcher.state).toBe("failing");
    expect(status.watcher.warning).toMatch(/may be missing/);
  });

  it("stops watching when Proton ends the session", async () => {
    const account = await fakeAccount();
    await enroll(account);
    await runDurableObjectAlarm(owner());
    account.revoked = true;
    await runDurableObjectAlarm(owner());
    expect(await alarmAt()).toBeNull();
  });
});

describe("the confirmation card's choices", () => {
  const SECOND = `${"Sc2dF5gH8jK1lZ4x".repeat(5)}mN6bV3==`;

  async function tools() {
    const { Client } = await import("@modelcontextprotocol/client");
    const { InMemoryTransport } = await import("@modelcontextprotocol/server");
    const { createServer } = await import("../src/mcp");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    type Result = { content: { text: string }[]; structuredContent?: Record<string, unknown>; _meta?: Record<string, unknown>; isError?: boolean };
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<Result>;
    const keys = (r: Result) => ({ actionId: r.structuredContent!.actionId as string, nonce: r._meta!["proton-mail/nonce"] as string });
    const status = async (actionId: string) => JSON.parse((await call("action_status", { actionId })).content[0]!.text).status as string;
    return { call, keys, status };
  }

  async function setUp() {
    const account = await fakeAccount();
    await enroll(account);
    account.deliver(SECOND, { subject: "Promoção", from: "ofertas@loja.example", labels: ["0", "5"] });
    return { account, ...(await tools()) };
  }

  it("titles the card with the whole action and lists every message from one request", async () => {
    const { account, call } = await setUp();
    const before = account.requests.length;
    const prepared = await call("prepare_organize", { changes: [{ message_ids: [MSG_ID, SECOND], move_to: "archive", mark: "read" }] });
    expect(prepared.structuredContent).toMatchObject({ title: "2 messages", ask: "Make this change?", actionLabel: "Archive" });
    const [change] = prepared.structuredContent?.changes as { title: string; items: unknown[] }[];
    expect(change!.title).toBe("Archive, mark as read");
    expect(change!.items).toEqual([
      { id: MSG_ID, from: "Loja", domain: "example.com", subject: "Fatura de novembro", date: new Date(1_795_000_000_000).toISOString() },
      { id: SECOND, from: "ofertas@loja.example", domain: "loja.example", subject: "Promoção", date: new Date(1_795_000_100_000).toISOString() },
    ]);
    const lookups = account.requests.slice(before).filter((r) => r.path.startsWith("/mail/v4/messages"));
    expect(lookups.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /mail/v4/messages"]);
  });

  it("runs only on the items the owner kept ticked", async () => {
    const { account, call, keys } = await setUp();
    const prepared = await call("prepare_organize", { changes: [
      { message_ids: [MSG_ID, SECOND], move_to: "archive", mark: "read" },
      { message_ids: [MSG_ID], add_label: "label-urgente" },
    ] });
    for (const keep of [[[SECOND, THREAD_ID], []], [[], []], [[SECOND]], [[], [SECOND]]]) {
      expect((await call("confirm_organize", { ...keys(prepared), keep })).isError).toBe(true);
    }
    expect(account.requests.some((r) => r.path === "/mail/v4/messages/label")).toBe(false);
    const done = await call("confirm_organize", { ...keys(prepared), keep: [[SECOND], []] });
    expect(done.content[0]!.text).toBe("1 message archived and marked as read");
    expect(account.requests.filter((r) => /messages\/(label|read)$/.test(r.path)).map((r) => r.body)).toEqual([
      { LabelID: "6", IDs: [SECOND] }, { IDs: [SECOND] },
    ]);
  });

  it("puts a whole triage on one card and runs its changes in order", async () => {
    const { account, call, keys } = await setUp();
    const prepared = await call("prepare_organize", { changes: [
      { message_ids: [MSG_ID, SECOND], move_to: "archive", mark: "read" },
      { message_ids: [MSG_ID], add_label: "label-urgente" },
      { thread_ids: [THREAD_ID], mark: "starred" },
    ] });
    expect(prepared.structuredContent).toMatchObject({ title: "2 messages and 1 thread", ask: "Make these 3 changes?", actionLabel: "Apply changes" });
    const done = await call("confirm_organize", keys(prepared));
    expect(done.content[0]!.text).toBe("2 messages archived and marked as read; 1 message labelled Urgente; 1 thread starred");
    expect(account.requests.filter((r) => r.method === "PUT" && r.path.startsWith("/mail/")).map((r) => r.path.slice(9))).toEqual([
      "messages/label", "messages/read", "messages/label", "conversations/label",
    ]);
    expect((await call("confirm_organize", keys(prepared))).content[0]!.text).toBe("This action was already confirmed.");
  });

  it("says what was done and what was not when a change fails halfway", async () => {
    const { account, call, keys } = await setUp();
    const prepared = await call("prepare_organize", { changes: [
      { message_ids: [MSG_ID, SECOND], move_to: "archive", mark: "read" },
      { message_ids: [MSG_ID], mark: "starred" },
    ] });
    account.failOnRoute = "PUT /mail/v4/messages/read";
    const failed = await call("confirm_organize", keys(prepared));
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).toMatch(/^Done: 2 messages archived\. Not done: 2 messages marked as read; 1 message starred\. Proton refused/);
    const status = JSON.parse((await call("action_status", { actionId: keys(prepared).actionId })).content[0]!.text);
    expect(status).toEqual({ status: "failed", result: failed.content[0]!.text });
  });

  it("shows the same treatment of many messages as one change, and writes it in batches", async () => {
    const { account, call, keys } = await setUp();
    const ids = Array.from({ length: 60 }, (_, i) => `message-number-${i}`);
    const change = { message_ids: ids, move_to: "archive", mark: "read" };
    const prepared = await call("prepare_organize", { changes: [change] });
    expect(prepared.structuredContent).toMatchObject({ title: "60 messages", ask: "Make this change?", actionLabel: "Archive", changes: [{ title: "Archive, mark as read" }] });
    expect((await call("confirm_organize", { ...keys(prepared), keep: [ids.slice(1)] })).content[0]!.text).toBe("59 messages archived and marked as read");
    const archived = account.requests.filter((r) => r.path === "/mail/v4/messages/label").map((r) => (r.body as { IDs: string[] }).IDs);
    expect(archived.map((batch) => batch.length)).toEqual([25, 25, 9]);
    expect(archived.flat()).toEqual(ids.slice(1));

    const second = await call("prepare_organize", { changes: [change] });
    account.failOnRoute = "PUT /mail/v4/messages/read";
    expect((await call("confirm_organize", keys(second))).content[0]!.text)
      .toMatch(/^Done: 25 messages archived\. Not done: 25 messages marked as read; 35 messages archived and marked as read\. /);
  });

  it("goes on from the same step when the session expires halfway", async () => {
    const { account, call, keys } = await setUp();
    const prepared = await call("prepare_organize", { changes: [{ message_ids: [MSG_ID], move_to: "archive", mark: "read" }] });
    account.expireOnRoute = "PUT /mail/v4/messages/read";
    expect((await call("confirm_organize", keys(prepared))).content[0]!.text).toBe("archived, marked as read");
    expect(account.requests.filter((r) => r.path === "/mail/v4/messages/label")).toHaveLength(1);
  });

  it("refuses more than one lookup can list", async () => {
    const { call } = await setUp();
    const ids = Array.from({ length: 125 }, (_, i) => `message-number-${i}`);
    const changes = [0, 25, 50, 75, 100].map((from) => ({ message_ids: ids.slice(from, from + 25), mark: "read" }));
    expect((await call("prepare_organize", { changes })).content[0]!.text).toContain("up to 100 messages");
    expect((await call("prepare_organize", { changes: changes.slice(0, 4) })).structuredContent?.title).toBe("100 messages");
  });

  it("treats an action that an earlier version prepared as expired", async () => {
    const { call, keys, status } = await setUp();
    const prepared = await call("prepare_organize", { changes: [{ message_ids: [MSG_ID], mark: "read" }] });
    const { actionId, nonce } = keys(prepared);
    const old = { data: { scope: "messages", ids: [MSG_ID], mutations: [{ op: "read" }], summary: "marked read" }, meta: { title: "Mark 1 message as read", fields: [], items: [] } };
    await runInDurableObject(owner(), (_: Mailbox, state) => {
      state.storage.sql.exec("UPDATE pending_actions SET kind = 'mark', payload = ? WHERE id = ?", JSON.stringify(old), actionId);
    });
    await evictDurableObject(owner());
    expect(await status(actionId)).toBe("expired");
    expect((await owner().confirmByOwner(actionId))).toEqual({ ok: false, error: "The action expired. Ask to prepare it again." });
    expect(await owner().actionPreview(actionId)).toMatchObject({ title: "Mark 1 message as read", status: "expired", changes: [] });
    expect((await call("confirm_organize", { actionId, nonce })).isError).toBe(true);
    expect(await status(crypto.randomUUID())).toBe("expired");
  });

  it("lets the owner edit subject/body on a send card or save it as a draft instead of sending", async () => {
    const { account, call, keys } = await setUp();
    const prepared = await call("prepare_send", { to: ["friend@proton.me"], subject: "Rascunho", body: "Antes" });
    expect(prepared.structuredContent?.canSaveDraft).toBe(true);

    const saved = await call("confirm_send", { ...keys(prepared), subject: "Novo assunto", body: "Depois", save_as_draft: true });
    expect(saved.content[0]!.text).toBe("saved to Drafts, not sent");
    expect(account.sent.packages).toBeUndefined();
    expect((account.sent.draft as { Message: { Subject: string } }).Message.Subject).toBe("Novo assunto");
  });

  it("does nothing once cancelled, and says so when the card loads again", async () => {
    const { account, call, keys, status } = await setUp();
    const prepared = await call("prepare_organize", { changes: [{ message_ids: [MSG_ID], mark: "read" }] });
    expect(await status(keys(prepared).actionId)).toBe("pending");
    expect((await call("cancel_action", keys(prepared))).content[0]!.text).toBe("Cancelled. Nothing was changed.");
    const late = await call("confirm_organize", keys(prepared));
    expect(late.content[0]!.text).toBe("This action was cancelled.");
    expect(account.requests.some((r) => r.path === "/mail/v4/messages/read")).toBe(false);
    expect(await status(keys(prepared).actionId)).toBe("cancelled");
  });

  it("retires a card that a corrected one replaces", async () => {
    const { call, keys, status } = await setUp();
    const first = await call("prepare_organize", { changes: [{ message_ids: [MSG_ID], move_to: "trash" }] });
    const second = await call("prepare_organize", { changes: [{ message_ids: [MSG_ID], move_to: "archive" }], replaces: keys(first).actionId });
    expect(second.structuredContent?.replaces).toBe(keys(first).actionId);
    expect((await call("confirm_organize", keys(first))).content[0]!.text).toBe("This card was replaced by a newer one.");
    expect((await call("confirm_organize", keys(second))).isError).toBeFalsy();
    expect(await status(keys(first).actionId)).toBe("replaced");
    expect(await status(keys(second).actionId)).toBe("done");
  });

  it("refuses to narrow a send", async () => {
    const { account, call, keys } = await setUp();
    const { actionId, nonce } = keys(await call("prepare_send", { to: ["friend@proton.me"], subject: "Oi", body: "Tudo bem?" }));
    const narrowed = await owner().confirm(actionId, "send", nonce, { keep: [[MSG_ID]] });
    expect(narrowed).toEqual({ ok: false, error: "Only messages and threads can be unticked." });
    expect(account.sent.packages).toBeUndefined();
  });
});
