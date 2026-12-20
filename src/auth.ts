import { actionLabel, MAIL_ICON, REVIEW_STYLE } from "./review";
import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { renderSVG } from "uqr";
import { APP_SCRIPT_PATH } from "./card";
import { iconResponse } from "./icons";
import type { ActionPreview } from "./mailbox";
import { type AuthProps, mailbox } from "./mcp";
import appScript from "./ui/mcp-app.vendor.js";

export type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

const OWNER_USER_ID = "owner";
export const ADMIN_PATH = "/admin";
const ADMIN_POLL_PATH = "/admin/enroll";
const CONFIRM_RE = /^\/confirm\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const SESSION_COOKIE = "pm_owner";
const SESSION_TTL_S = 12 * 3600;

// Only claude.ai, chatgpt.com (HTTPS) and local loopback callbacks (for Claude
// Code / Codex CLI / native MCP clients, RFC 8252) may receive an OAuth code.
const WEB_REDIRECT_HOSTS = new Set(["claude.ai", "chatgpt.com"]);
const LOCAL_REDIRECT_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function checkRedirect(redirectUri: string): { allowed: boolean; host: string; isLocal: boolean } {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return { allowed: false, host: redirectUri, isLocal: false };
  }
  const host = url.hostname.toLowerCase();
  if (WEB_REDIRECT_HOSTS.has(host) && url.protocol === "https:") return { allowed: true, host, isLocal: false };
  if (LOCAL_REDIRECT_HOSTS.has(host) && (url.protocol === "http:" || url.protocol === "https:")) {
    return { allowed: true, host: url.host, isLocal: true };
  }
  return { allowed: false, host: host || redirectUri, isLocal: false };
}

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(status: number, body: string, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark">
<style>
:root{color-scheme:light dark}
body{font:15px/1.45 system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem;color:light-dark(#141413,#faf9f5);background:light-dark(#fff,#171716)}
svg{width:16rem;height:16rem}
h1{font-size:1.25rem;margin:0 0 .75rem}
dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 12px;margin:0 0 1rem}
dt{color:light-dark(#555,#bbb)}
dd{margin:0;overflow-wrap:anywhere}
dd.long{grid-column:1/-1;white-space:pre-wrap;padding:10px 12px;background:light-dark(#f5f4ed,#262624);border-radius:8px}
ul.items{list-style:none;padding:0;margin:0 0 1rem;border:1px solid light-dark(#ddd,#333);border-radius:8px}
ul.items li{padding:8px 12px;border-top:1px solid light-dark(#eee,#2c2c2a)}
ul.items li:first-child{border-top:none}
ul.items label{display:flex;gap:10px;align-items:flex-start;cursor:pointer}
.meta{color:light-dark(#555,#aaa);font-size:.875rem}
input[type=password],input[type=text],textarea{font:inherit;width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid light-dark(#ccc,#444);background:light-dark(#faf9f5,#262624);color:inherit}
textarea{min-height:140px;resize:vertical}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:1rem}
button{font:inherit;padding:8px 16px;border-radius:8px;cursor:pointer;border:1px solid light-dark(#bbb,#555);background:transparent;color:inherit}
button.primary{border:none;font-weight:600;background:light-dark(#141413,#faf9f5);color:light-dark(#fff,#141413)}
.status{padding:10px 12px;border-radius:8px;background:light-dark(#f5f4ed,#262624)}
.status.ok{background:light-dark(#e9f1dc,#1b4614);color:light-dark(#265b19,#7ab948)}
.status.err{background:light-dark(#f7ecec,#602a28);color:light-dark(#7f2c28,#ee8884)}
</style>${body}`,
    { status, headers },
  );
}

const json = (value: unknown, headers = new Headers()) => {
  headers.set("Content-Type", "application/json");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(value), { headers });
};

const notFound = () => new Response("Not found", { status: 404 });

// The owner token is never stored: the Worker keeps only its SHA-256
// (secret OWNER_TOKEN_SHA256, hex) and compares hashes in constant time.
export async function isOwner(env: Env, presented: string): Promise<boolean> {
  const expected = env.OWNER_TOKEN_SHA256?.trim().toLowerCase();
  if (!expected || !/^[0-9a-f]{64}$/.test(expected) || presented.length < 32) return false;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(presented)));
  const expectedBytes = Uint8Array.from(expected.match(/../g)!, (hex) => parseInt(hex, 16));
  return crypto.subtle.timingSafeEqual(digest, expectedBytes);
}

// HMAC helpers for the /confirm/<id> owner browser session & CSRF tokens.
async function hmacKey(env: Env): Promise<CryptoKey | undefined> {
  const secret = env.OWNER_TOKEN_SHA256?.trim().toLowerCase();
  if (!secret || !/^[0-9a-f]{64}$/.test(secret)) return undefined;
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

const toHex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (hex: string) => (/^[0-9a-f]+$/i.test(hex) && hex.length % 2 === 0 ? Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16)) : undefined);

async function signValue(env: Env, value: string): Promise<string> {
  const key = await hmacKey(env);
  if (!key) throw new Error("OWNER_TOKEN_SHA256 not configured.");
  return toHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

async function verifyValue(env: Env, value: string, sigHex: string): Promise<boolean> {
  const key = await hmacKey(env);
  const sig = fromHex(sigHex);
  if (!key || !sig) return false;
  return crypto.subtle.verify("HMAC", key, sig, new TextEncoder().encode(value));
}

function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("Cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return undefined;
}

async function validSessionExp(request: Request, env: Env): Promise<string | undefined> {
  const raw = readCookie(request, SESSION_COOKIE);
  if (!raw) return undefined;
  const [exp, sig] = raw.split(".");
  if (!exp || !sig || !/^\d+$/.test(exp)) return undefined;
  if (Number(exp) < Math.floor(Date.now() / 1000)) return undefined;
  return (await verifyValue(env, `owner:${exp}`, sig)) ? exp : undefined;
}

async function createSessionCookie(request: Request, env: Env): Promise<string> {
  const exp = String(Math.floor(Date.now() / 1000) + SESSION_TTL_S);
  const sig = await signValue(env, `owner:${exp}`);
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${exp}.${sig}; Path=/confirm; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_S}${secure}`;
}

const tokenField = `<p><label>Owner token<br><input type="password" name="token" autocomplete="current-password" required></label></p>`;

function consentPage(details: ConsentDescription, handle: string, redirect: { host: string; isLocal: boolean }): string {
  const name = escape(details.clientName);
  const where = redirect.isLocal
    ? `a local client on your machine (<strong>${escape(redirect.host)}</strong>)`
    : `<strong>${escape(redirect.host)}</strong>`;
  return `<title>Authorize ${name}</title>
<h1>Allow ${name} to access your e-mail?</h1>
<p>Access goes to ${where}.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  ${tokenField}
  <div class="actions"><button class="primary" name="decision" value="approve">Allow</button> <button name="decision" value="deny" formnovalidate>Deny</button></div>
</form>`;
}

async function authorize(request: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;

  if (request.method === "GET") {
    const authRequest = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(authRequest);
    const redirect = checkRedirect(authRequest.redirectUri);
    if (!redirect.allowed) {
      return page(400, `<p>This server only accepts connections from claude.ai, ChatGPT, or localhost, not from ${escape(redirect.host)}.</p>`);
    }
    const consent = await oauth.beginConsent(authRequest);
    return page(200, consentPage(details, consent.handle, redirect), consent.headers);
  }

  if (request.method !== "POST") return new Response(null, { status: 405 });
  const form = await request.formData();
  const handle = String(form.get("handle"));
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  if (!(await isOwner(env, String(form.get("token") ?? "")))) return page(403, "<p>Invalid owner token.</p>");
  const approved = await oauth.approveConsent(request, handle, { scope: [] });
  const props: AuthProps = { owner: env.OWNER_EMAIL };
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: OWNER_USER_ID,
    metadata: {},
    scope: approved.request.scope,
    props,
  });
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

// ---- Web confirmation page for CLI clients without MCP App cards (/confirm/<id>) ----

function reviewPage(status: number, body: string): Response {
  return page(status, `<style>
    body { background:light-dark(#f6f6fb,#181720); max-width:40rem; padding:0 10px; margin:clamp(12px,6vw,64px) auto }
    ${REVIEW_STYLE}
    .review { box-shadow:0 8px 32px #1912380a }

  </style><main class="review" lang="en">
    <header><div class="brand">${MAIL_ICON}Proton Mail</div><span class="meta">Owner review</span></header>
    ${body}
  </main>`);
}

function renderConfirmPage(preview: ActionPreview, csrf: string): string {
  const title = escape(preview.title);
  if (preview.status !== "pending") {
    const cls = preview.status === "done" ? "ok" : preview.status === "failed" ? "err" : "";
    const msg = preview.result || (preview.status === "expired" ? "This action expired. Ask your assistant to prepare it again." : preview.status);
    return `<title>${title}</title><h1>${title}</h1><div class="status ${cls}">${escape(msg)}</div>`;
  }
  const fieldsHtml = preview.fields
    .filter((f) => !(preview.editable && (f.label === "Subject" || f.label === "Message")))
    .map((f) => `<dt>${escape(f.label)}</dt><dd class="${f.long ? "long" : ""}">${escape(f.value)}</dd>`)
    .join("");
  const editorHtml = preview.editable && preview.draft
    ? `<div class="editor"><label>Subject<input type="text" name="subject" maxlength="300" value="${escape(preview.draft.subject)}"></label>
       <label>Message<textarea name="body" maxlength="50000" required>${escape(preview.draft.body)}</textarea></label></div>`
    : "";
  const itemsHtml = preview.items.length
    ? `<ul class="items">${preview.items
        .map(
          (item) => `<li><label><input type="checkbox" name="ids" value="${escape(item.id)}" checked><div><strong>${escape(item.from || item.domain || "Unknown sender")}</strong><div class="meta">${escape(item.subject)}</div></div></label></li>`,
        )
        .join("")}</ul>`
    : "";
  const saveDraftBtn = preview.canSaveDraft ? `<button name="decision" value="save_draft">Save draft</button>` : "";
  const mins = Math.max(1, Math.ceil((preview.expiresAt - Date.now()) / 60_000));
  return `<title>${title}</title>
<div><h1>${title}</h1>${preview.kind === "draft" ? '<p class="caption">Saves to Drafts without sending.</p>' : ""}</div>
${fieldsHtml ? `<dl>${fieldsHtml}</dl>` : ""}
<form method="post">
  <input type="hidden" name="csrf" value="${escape(csrf)}">
  ${editorHtml}
  ${preview.items.length ? '<p class="caption">Only checked items will change.</p>' : ""}
  ${itemsHtml}
  <p class="meta">Expires in ${mins} min.</p>
  <div class="actions">
    <button class="cancel" name="decision" value="cancel" formnovalidate>Cancel</button>
    ${saveDraftBtn}
    <button class="primary" name="decision" value="confirm">${actionLabel(preview.kind, preview.fields.some((f) => f.label === "Scheduled"))}</button>
  </div>
</form>`;
}

async function confirmWeb(request: Request, env: Env, actionId: string): Promise<Response> {
  if (request.method === "GET") {
    const exp = await validSessionExp(request, env);
    if (!exp) {
      return reviewPage(
        200,
        `<title>Review action</title><h1>Sign in to review this action</h1>
<p>Enter your owner token here to review the details. Signing in makes no changes. Never paste your token into chat.</p>
<form method="post"><input type="hidden" name="step" value="unlock">${tokenField}<div class="actions"><button class="primary">Continue</button></div></form>`,
      );
    }
    const preview = await mailbox().actionPreview(actionId);
    if (!preview) return reviewPage(404, "<title>Not found</title><h1>Unknown action</h1><p>This confirmation link does not exist or already expired.</p>");
    const csrf = await signValue(env, `csrf:${actionId}:${exp}`);
    return reviewPage(200, renderConfirmPage(preview, csrf));
  }

  if (request.method !== "POST") return new Response(null, { status: 405 });
  const form = await request.formData();

  if (form.get("step") === "unlock") {
    if (!(await isOwner(env, String(form.get("token") ?? "")))) return reviewPage(403, "<p>Invalid owner token.</p>");
    const headers = new Headers({ Location: `/confirm/${actionId}`, "Set-Cookie": await createSessionCookie(request, env) });
    return new Response(null, { status: 303, headers });
  }

  const exp = await validSessionExp(request, env);
  const csrf = String(form.get("csrf") ?? "");
  if (!exp || !(await verifyValue(env, `csrf:${actionId}:${exp}`, csrf))) {
    return reviewPage(403, "<p>Your session expired. Reload the page and try again.</p>");
  }

  const decision = String(form.get("decision") ?? "");
  if (decision === "cancel") {
    const out = await mailbox().cancelByOwner(actionId);
    return reviewPage(200, `<title>Cancelled</title><h1>Action cancelled</h1><div class="status ${out.ok ? "" : "err"}">${escape(out.ok ? out.value : out.error)}</div>`);
  }
  if (decision !== "confirm" && decision !== "save_draft") return reviewPage(400, "<p>Unknown decision.</p>");

  const preview = await mailbox().actionPreview(actionId);
  if (!preview) return reviewPage(404, "<p>Unknown action.</p>");
  const ids = preview.items.length ? form.getAll("ids").map(String).filter(Boolean) : undefined;
  const subject = preview.editable && form.has("subject") ? String(form.get("subject") ?? "") : undefined;
  const body = preview.editable && form.has("body") ? String(form.get("body") ?? "") : undefined;
  const out = await mailbox().confirmByOwner(actionId, {
    ids: ids && ids.length < preview.items.length ? ids : ids?.length === 0 ? [] : undefined,
    subject,
    body,
    saveAsDraft: decision === "save_draft",
  });
  return reviewPage(
    out.ok ? 200 : 400,
    `<title>${escape(preview.title)}</title><h1>${escape(preview.title)}</h1><div class="status ${out.ok ? "ok" : "err"}">${escape(out.ok ? out.value : out.error)}</div>`,
  );
}

// ---- Proton sign-in: closed unless the owner opens it ----

// /admin exists only while the secret ENROLL_OPEN is "1"; otherwise it is a
// 404 like any unknown path. Even open, it asks for the owner token.
const enrollOpen = (env: Env) => env.ENROLL_OPEN === "1";

function qrPage(enrollId: string, code: string): string {
  return `<title>Sign in to Proton</title>
<h1>Scan with the Proton app</h1>
<p>In the Proton Mail app on your phone: <strong>Settings → Sign in on another device</strong>, then scan:</p>
${renderSVG(code, { border: 2 })}
<p id="status">Waiting for approval…</p>
<script>
  const body = JSON.stringify({ enrollId: ${JSON.stringify(enrollId)} });
  const status = document.getElementById("status");
  async function poll() {
    let step;
    try {
      const r = await fetch(${JSON.stringify(ADMIN_POLL_PATH)}, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      step = await r.json();
    } catch { step = { state: "waiting" }; }
    if (step.state === "done") { status.textContent = "Done: " + step.email + " is connected to this server. Turn ENROLL_OPEN off."; return; }
    if (step.state === "failed") { status.textContent = step.reason; return; }
    if (step.state === "verify") {
      status.textContent = "";
      const a = Object.assign(document.createElement("a"), { href: step.url, target: "_blank", rel: "noopener", textContent: "Solve Proton's CAPTCHA here" });
      status.append("Proton asked for verification. ", a, ". This page continues on its own afterwards.");
    }
    setTimeout(poll, 3000);
  }
  setTimeout(poll, 3000);
</script>`;
}

async function admin(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET") {
    const { enrolled, email } = await mailbox().status();
    return page(200, `<title>Proton</title>
<h1>Sign in to Proton</h1>
<p>${enrolled ? `Active session for ${escape(email ?? "")}. Signing in again replaces it.` : "No Proton session."}</p>
<form method="post">${tokenField}<p><button class="primary">Show QR code</button></p></form>`);
  }
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const form = await request.formData();
  if (!(await isOwner(env, String(form.get("token") ?? "")))) return page(403, "<p>Invalid owner token.</p>");
  const started = await mailbox().startEnrollment();
  if (!started.ok) return page(502, `<p>${escape(started.error)}</p>`);
  return page(200, qrPage(started.value.enrollId, started.value.code));
}

// The enrollment ID is a random UUID handed only to the page that passed the
// token check; polling with it is what completes the sign-in.
async function adminPoll(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const { enrollId } = (await request.json()) as { enrollId?: unknown };
  if (typeof enrollId !== "string") return json({ state: "failed", reason: "Invalid request." });
  return json(await mailbox().pollEnrollment(enrollId));
}

export const defaultHandler = {
  async fetch(request: Request, env: AuthEnv): Promise<Response> {
    const { pathname } = new URL(request.url);
    const image = iconResponse(pathname);
    if (image) return image;
    if (pathname === APP_SCRIPT_PATH) {
      return new Response(appScript, {
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }
    const confirmMatch = CONFIRM_RE.exec(pathname);
    if (confirmMatch) return confirmWeb(request, env, confirmMatch[1]!);
    if (pathname === ADMIN_PATH) return enrollOpen(env) ? admin(request, env) : notFound();
    if (pathname === ADMIN_POLL_PATH) return enrollOpen(env) ? adminPoll(request) : notFound();
    if (pathname !== "/authorize") return notFound();
    try {
      return await authorize(request, env);
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
        return page(400, `<p>${escape(message)}</p>`);
      }
      throw error;
    }
  },
};
