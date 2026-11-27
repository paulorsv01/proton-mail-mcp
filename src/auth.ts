import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { renderSVG } from "uqr";
import { APP_SCRIPT_PATH } from "./card";
import { iconResponse } from "./icons";
import { type AuthProps, mailbox } from "./mcp";
import appScript from "./ui/mcp-app.vendor.js";

export type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

const OWNER_USER_ID = "owner";
export const ADMIN_PATH = "/admin";
const ADMIN_POLL_PATH = "/admin/enroll";

// Only these clients may receive a token: a stranger who registers a client
// cannot get one sent to their own server even if the owner is tricked into
// pasting the owner token.
const ALLOWED_REDIRECT_HOSTS = new Set(["claude.ai", "chatgpt.com"]);

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(status: number, body: string, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem}svg{width:16rem;height:16rem}</style>${body}`,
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

const tokenField = `<p><label>Token do dono<br><input type="password" name="token" autocomplete="current-password" required></label></p>`;

function consentPage(details: ConsentDescription, handle: string): string {
  const name = escape(details.clientName);
  return `<title>Autorizar ${name}</title>
<h1>Permitir que ${name} acesse seu e-mail?</h1>
<p>O acesso vai para <strong>${escape(details.redirectHost)}</strong>.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  ${tokenField}
  <p><button name="decision" value="approve">Permitir</button> <button name="decision" value="deny" formnovalidate>Negar</button></p>
</form>`;
}

async function authorize(request: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;

  if (request.method === "GET") {
    const authRequest = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(authRequest);
    if (!ALLOWED_REDIRECT_HOSTS.has(details.redirectHost)) {
      return page(400, `<p>Este servidor só aceita conexões do claude.ai e do ChatGPT, não de ${escape(details.redirectHost)}.</p>`);
    }
    const consent = await oauth.beginConsent(authRequest);
    return page(200, consentPage(details, consent.handle), consent.headers);
  }

  if (request.method !== "POST") return new Response(null, { status: 405 });
  const form = await request.formData();
  const handle = String(form.get("handle"));
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  if (!(await isOwner(env, String(form.get("token") ?? "")))) return page(403, "<p>Token do dono inválido.</p>");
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

// ---- Proton sign-in: closed unless the owner opens it ----

// /admin exists only while the secret ENROLL_OPEN is "1"; otherwise it is a
// 404 like any unknown path. Even open, it asks for the owner token.
const enrollOpen = (env: Env) => env.ENROLL_OPEN === "1";

function qrPage(enrollId: string, code: string): string {
  return `<title>Entrar na Proton</title>
<h1>Escaneie com o app da Proton</h1>
<p>No app da Proton Mail no celular: <strong>Configurações → Entrar em outro dispositivo</strong>, e escaneie:</p>
${renderSVG(code, { border: 2 })}
<p id="status">Aguardando a aprovação…</p>
<script>
  const body = JSON.stringify({ enrollId: ${JSON.stringify(enrollId)} });
  const status = document.getElementById("status");
  async function poll() {
    let step;
    try {
      const r = await fetch(${JSON.stringify(ADMIN_POLL_PATH)}, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      step = await r.json();
    } catch { step = { state: "waiting" }; }
    if (step.state === "done") { status.textContent = "Pronto: " + step.email + " está ligado ao servidor. Desligue ENROLL_OPEN."; return; }
    if (step.state === "failed") { status.textContent = step.reason; return; }
    if (step.state === "verify") {
      status.textContent = "";
      const a = Object.assign(document.createElement("a"), { href: step.url, target: "_blank", rel: "noopener", textContent: "Resolva o captcha da Proton aqui" });
      status.append("A Proton pediu verificação. ", a, ". Depois disso esta página continua sozinha.");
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
<h1>Entrar na Proton</h1>
<p>${enrolled ? `Sessão ativa para ${escape(email ?? "")}. Entrar de novo substitui a sessão atual.` : "Nenhuma sessão da Proton."}</p>
<form method="post">${tokenField}<p><button>Mostrar QR</button></p></form>`);
  }
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const form = await request.formData();
  if (!(await isOwner(env, String(form.get("token") ?? "")))) return page(403, "<p>Token do dono inválido.</p>");
  const started = await mailbox().startEnrollment();
  if (!started.ok) return page(502, `<p>${escape(started.error)}</p>`);
  return page(200, qrPage(started.value.enrollId, started.value.code));
}

// The enrollment ID is a random UUID handed only to the page that passed the
// token check; polling with it is what completes the sign-in.
async function adminPoll(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const { enrollId } = (await request.json()) as { enrollId?: unknown };
  if (typeof enrollId !== "string") return json({ state: "failed", reason: "Pedido inválido." });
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
    if (pathname === ADMIN_PATH) return enrollOpen(env) ? admin(request, env) : notFound();
    if (pathname === ADMIN_POLL_PATH) return enrollOpen(env) ? adminPoll(request) : notFound();
    if (pathname !== "/authorize") return notFound();
    try {
      return await authorize(request, env);
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const message = error instanceof AuthorizationError ? error.description : "Não foi possível verificar este app.";
        return page(400, `<p>${escape(message)}</p>`);
      }
      throw error;
    }
  },
};
