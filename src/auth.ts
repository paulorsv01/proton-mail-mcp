import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { renderSVG } from "uqr";
import { CARD_STYLE, LOOK } from "./card";
import { APP_SCRIPT_PATH, frameStyle } from "./frame";
import { iconResponse } from "./icons";
import type { ActionPreview } from "./mailbox";
import { type AuthProps, mailbox } from "./mcp";
import { seal, unseal } from "./seal";
import { askToSignIn, finishSignIn, SIGN_IN_PATH, signedIn, SignInError } from "./signin";
import appScript from "./ui/mcp-app.vendor.js";

export type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

const OWNER_USER_ID = "owner";
export const ADMIN_PATH = "/admin";
const ADMIN_POLL_PATH = "/admin/enroll";
const CONFIRM_RE = /^\/confirm\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
/** How long a review page stays usable. */
const FORM_MS = 12 * 3600_000;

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

const PLAIN_STYLE = `
body{font:15px/1.45 system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem;color:light-dark(#141413,#faf9f5);background:light-dark(#fff,#171716)}
svg{width:16rem;height:16rem}
h1{font-size:1.25rem;margin:0 0 .75rem}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:1rem}
button{font:inherit;padding:8px 16px;border-radius:8px;cursor:pointer;border:1px solid light-dark(#bbb,#555);background:transparent;color:inherit}
button.primary{border:none;font-weight:600;background:light-dark(#141413,#faf9f5);color:light-dark(#fff,#141413)}
`;

function page(status: number, body: string, headers = new Headers(), style = PLAIN_STYLE): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark">
<style>:root{color-scheme:light dark}${style}</style>${body}`,
    { status, headers },
  );
}

const json = (value: unknown, headers = new Headers()) => {
  headers.set("Content-Type", "application/json");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(value), { headers });
};

const notFound = () => new Response("Not found", { status: 404 });

const signInProblem = (error: SignInError) => page(error.status, `<title>Not signed in</title><h1>Not signed in</h1><p>${escape(error.message)}</p>`);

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
  <div class="actions"><button class="primary" name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></div>
</form>`;
}

async function authorize(request: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;

  if (!(await signedIn(request, env))) return askToSignIn(request, env);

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

// ---- Web confirmation page for clients that show no card (/confirm/<id>) ----

const REVIEW_STYLE = `
body { max-width:40rem; margin:clamp(12px,6vw,64px) auto; padding:0 10px; background:light-dark(#faf9f5,#262624) }
${frameStyle(LOOK)}${CARD_STYLE}
.card form { display:contents }
`;

type Shown = { title: string; detail?: string; pill?: string; body?: string };

function reviewPage(status: number, { title, detail = "", pill = "", body = "" }: Shown): Response {
  return page(status, `<title>${escape(title)}</title><main class="card" lang="en">
<header><span class="icon">${LOOK.icon}</span><div class="names"><h1>${escape(title)}</h1><p>${escape(detail)}</p></div><span class="pill">${escape(pill)}</span></header>
${body}</main>`, undefined, REVIEW_STYLE);
}

const ENDED: Record<string, string> = {
  executing: "Still working. Reload this page in a moment.",
  cancelled: "Cancelled. Nothing was changed.",
  replaced: "A newer card replaced this one. Nothing was changed.",
  expired: "Expired. Ask your assistant to prepare it again.",
};

function ended(status: number, preview: ActionPreview): Response {
  const tone = preview.status === "done" ? "success" : preview.status === "failed" ? "danger" : "";
  return reviewPage(status, {
    title: preview.title,
    body: `<div class="notice" data-tone="${tone}">${escape(ENDED[preview.status] ?? preview.result)}</div>`,
  });
}

function reviewForm(preview: ActionPreview, csrf: string): string {
  const fields = preview.fields.map((f) => `<dt>${escape(f.label)}</dt><dd>${escape(f.value)}</dd>`).join("");
  const editor = preview.draft
    ? `<div class="editor"><label>Subject<input name="subject" maxlength="300" value="${escape(preview.draft.subject)}"></label>
<label>Message<textarea name="body" rows="6" maxlength="50000" required>\n${escape(preview.draft.body)}</textarea></label></div>`
    : "";
  const changes = preview.changes.map((change, i) => `<ul><li class="change"><div><b>${escape(change.title)}</b><small>${change.items.length} ${change.noun}${change.items.length === 1 ? "" : "s"}. Only what stays ticked changes.</small></div></li>${change.items
    .map((item) => `<li class="item"><label><input type="checkbox" name="keep" value="${i}:${escape(item.id)}" checked><b>${escape(item.from || item.domain || "Unknown sender")}</b><small>${escape(item.subject)}</small></label></li>`)
    .join("")}</ul>`).join("");
  return `<dl>${fields}</dl>
<form method="post">
<input type="hidden" name="csrf" value="${escape(csrf)}">
${editor}${changes && `<div class="changes">${changes}</div>`}
<div class="actions">
<button class="button quiet" name="decision" value="cancel" formnovalidate>Cancel</button>
${preview.canSaveDraft ? '<button class="button" name="decision" value="save_draft">Save draft</button>' : ""}
<button class="button primary" name="decision" value="confirm">${escape(preview.actionLabel)}</button>
</div>
</form>`;
}

const UNKNOWN: Shown = { title: "Unknown action", detail: "This link does not exist or its action expired." };

async function confirmWeb(request: Request, env: Env, actionId: string): Promise<Response> {
  if (!(await signedIn(request, env))) return askToSignIn(request, env);
  if (request.method === "GET") {
    const preview = await mailbox().actionPreview(actionId);
    if (!preview) return reviewPage(404, UNKNOWN);
    if (preview.status !== "pending") return ended(200, preview);
    return reviewPage(200, {
      title: preview.title,
      detail: preview.ask,
      pill: `${Math.max(1, Math.ceil((preview.expiresAt - Date.now()) / 60_000))} min to answer`,
      body: reviewForm(preview, await seal("form", actionId, FORM_MS)),
    });
  }

  if (request.method !== "POST") return new Response(null, { status: 405 });
  const form = await request.formData();
  // Only a page this Worker made for this action may confirm it.
  if ((await unseal("form", String(form.get("csrf") ?? ""))) !== actionId) {
    return reviewPage(403, { title: "This page expired", detail: "Reload it and try again." });
  }

  const decision = String(form.get("decision") ?? "");
  if (decision !== "cancel" && decision !== "confirm" && decision !== "save_draft") return reviewPage(400, { title: "Unknown answer" });
  const preview = await mailbox().actionPreview(actionId);
  if (!preview) return reviewPage(404, UNKNOWN);
  const ticked = form.getAll("keep").map(String);
  const out = decision === "cancel" ? await mailbox().cancelByOwner(actionId) : await mailbox().confirmByOwner(actionId, {
    keep: preview.changes.length
      ? preview.changes.map((change, i) => change.items.map((item) => item.id).filter((id) => ticked.includes(`${i}:${id}`)))
      : undefined,
    subject: form.has("subject") ? String(form.get("subject")) : undefined,
    body: form.has("body") ? String(form.get("body")) : undefined,
    saveAsDraft: decision === "save_draft",
  });
  // What the server refused leaves the action as it was, so say why.
  if (!out.ok) return ended(400, { ...preview, status: "failed", result: out.error });
  return ended(200, { ...preview, status: decision === "cancel" ? "cancelled" : "done", result: out.value });
}

// ---- Proton sign-in: closed unless the owner opens it ----

// /admin exists only while the secret ENROLL_OPEN is "1"; otherwise it is a
// 404 like any unknown path. Even open, it needs the owner signed in.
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
  if (!(await signedIn(request, env))) return askToSignIn(request, env);
  if (request.method === "GET") {
    const { enrolled, email } = await mailbox().status();
    return page(200, `<title>Proton</title>
<h1>Sign in to Proton</h1>
<p>${enrolled ? `Active session for ${escape(email ?? "")}. Signing in again replaces it.` : "No Proton session."}</p>
<form method="post"><p><button class="primary">Show QR code</button></p></form>`);
  }
  if (request.method !== "POST") return new Response(null, { status: 405 });
  // The cookie is SameSite=Lax, but pages on sibling domains count as the same site.
  if (request.headers.get("Origin") !== new URL(request.url).origin) return new Response("Forbidden", { status: 403 });
  const started = await mailbox().startEnrollment();
  if (!started.ok) return page(502, `<p>${escape(started.error)}</p>`);
  return page(200, qrPage(started.value.enrollId, started.value.code));
}

// The enrollment ID is a random UUID handed only to the page that passed the
// sign-in; polling with it is what completes the sign-in.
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
    try {
      if (confirmMatch) return await confirmWeb(request, env, confirmMatch[1]!);
      if (pathname === SIGN_IN_PATH && request.method === "GET") return await finishSignIn(request, env);
      if (pathname === ADMIN_PATH) return enrollOpen(env) ? await admin(request, env) : notFound();
      if (pathname === ADMIN_POLL_PATH) return enrollOpen(env) ? await adminPoll(request) : notFound();
      if (pathname !== "/authorize") return notFound();
      return await authorize(request, env);
    } catch (error) {
      if (error instanceof SignInError) return signInProblem(error);
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
        return page(400, `<p>${escape(message)}</p>`);
      }
      throw error;
    }
  },
};
