import { type Brand, framePage } from "./frame";
import type { ActionMeta } from "./mailbox";

export const VERSION = "0.7.0";
// Clients keep a card's page by its address, so a new design needs a new one.
// The old addresses serve the same page to the conversations that hold them.
export const CARD_URI = "ui://proton-mail/confirm-v3.html";
export const OLD_CARD_URIS = ["ui://proton-mail/confirm.html", "ui://proton-mail/confirm-v2.html"];
export const NONCE_META_KEY = "proton-mail/nonce";

/** What the card gets, and the assistant may read. The confirmation code travels apart, in _meta. */
export type CardContent = ActionMeta & { actionId: string; confirmTool: string; expiresAt: number; replaces?: string };

export const LOOK: Brand = {
  icon: `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="3"/><path d="m3 6 9 7 9-7"/></svg>`,
  brand: "light-dark(#5b3bce,#bcacff)",
  tint: "light-dark(#f0ecff,#393052)",
};

/** For the card and for the review page: the text to edit and the changes to untick. */
export const CARD_STYLE = `
.card .button.primary:hover:enabled { background:var(--brand) }
.card .editor { display:grid; gap:12px }
.card .editor label { display:grid; gap:4px; font-size:13px; color:var(--soft) }
.card .editor :is(input,textarea) { width:100%; padding:10px 12px; border:1px solid var(--line); border-radius:10px; background:var(--wash); color:var(--ink); font:inherit; font-size:14px }
.card .editor textarea { field-sizing:content; min-height:7em; max-height:20em; resize:none; line-height:1.5 }
.card .changes { display:grid; gap:12px }
.card .changes ul { overflow:hidden }
.card .changes .change { background:var(--wash) }
.card .changes .change > div { padding:10px 12px }
.card .changes :is(b,small) { display:block }
.card .changes b { font-weight:550 }
.card .changes time { font-size:12px; color:var(--soft) }
.card .changes input { grid-row:1/3 }
.card .changes .item label { grid-template-columns:auto minmax(0,1fr) auto }
.card .changes .item small { grid-column:2/4 }
.card .changes .item:has(input:not(:checked)) :is(b,small) { color:var(--soft); text-decoration:line-through }
.card .changes .more { width:100%; min-height:44px; padding:0 12px; border:0; background:none; color:var(--brand); font:inherit; font-weight:550; text-align:left; cursor:pointer }
.card .changes .more:focus-visible { outline-offset:-2px }
@container (max-width:430px) {
.card .editor :is(input,textarea) { font-size:16px }
.card .actions .button { padding:8px }
.card:not([data-folded]) header { flex-wrap:wrap }
.card:not([data-folded]) .names { flex-basis:auto; max-width:calc(100% - 48px) }
.card:not([data-folded]) .pill { margin-left:auto }
}
`;

const BODY = `<dl id="fields"></dl>
<div class="editor" id="editor" hidden>
<label>Subject<input id="subject" maxlength="300"></label>
<label>Message<textarea id="body" rows="6" maxlength="50000"></textarea></label>
</div>
<div class="changes" id="changes" hidden></div>`;

const ACTIONS = `<button class="button quiet" id="cancel">Cancel</button><button class="button" id="save" hidden>Save draft</button><button class="button primary" id="confirm">Confirm</button>`;

const script = (origin: string) => String.raw`
const ENDS = { replaced: "replaced by the card below", cancelled: "cancelled, nothing was changed", expired: "expired without an answer" };
let sc = null, nonce, timer;
let busy = false, touched = false; // touched: the owner edited or unticked something.
let ticks = []; // The checkboxes of each change.
const visible = () => (sc.changes.length > 1 ? 3 : 5); // Items a change shows at first.

const date = (value, options) => {
  const at = new Date(value);
  return Number.isFinite(at.getTime()) ? new Intl.DateTimeFormat(chat.locale, { timeZone: chat.timeZone, ...options }).format(at) : "";
};
// The server writes times in UTC. The owner reads them in the chat's time zone.
const local = (text) => String(text).replace(/(\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC/g, (_, day, time) => date(day + "T" + time + "Z", { dateStyle: "medium", timeStyle: "short" }));

const senders = (items) => {
  const counts = new Map();
  for (const { domain } of items) if (domain) counts.set(domain, (counts.get(domain) ?? 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1]);
  if (items.length <= visible() || !top.length) return "";
  return ", from " + top.slice(0, 3).map(([domain, n]) => domain + " (" + n + ")").join(", ") + (top.length > 3 ? " and " + (top.length - 3) + " more" : "");
};

const kept = () => ticks.map((boxes) => boxes.filter((box) => box.checked).map((box) => box.value));
const edits = () => {
  const subject = $("subject").value, body = $("body").value;
  return !sc.draft || (subject === sc.draft.subject && body === sc.draft.body) ? {} : { subject, body };
};
/** What the owner changed on the card, which only the card knows. */
const own = () => {
  const { subject, body } = edits();
  if (body !== undefined) return "\nThe owner rewrote it. Keep this text if you prepare it again.\nSubject: " + subject + "\nMessage: " + body;
  return sc.changes.map(({ title }, i) => {
    const off = ticks[i].filter((box) => !box.checked).map((box) => box.value);
    return off.length ? "\nThe owner unticked, in \"" + title + "\": " + off.join(", ") : "";
  }).join("");
};
// A newer card would start without those changes, so the assistant hears of them before it makes one.
const share = () => { if (!busy && !folded) tell("The card \"" + sc.title + "\" waits for the owner." + own()); };
const check = () => {
  const blank = Boolean(sc.draft) && !$("body").value.trim();
  $("confirm").disabled = $("save").disabled = blank || (ticks.length > 0 && !kept().flat().length);
  say(blank ? "Write a message first." : "", "warning");
};

function group({ title, noun, items }) {
  const boxes = items.map(({ id }) => make("input", { type: "checkbox", checked: true, value: id }));
  const all = make("input", { type: "checkbox", checked: true });
  const detail = make("small");
  const total = items.length + " " + noun + (items.length === 1 ? "" : "s") + senders(items);
  const count = () => {
    const on = boxes.filter((box) => box.checked).length;
    all.checked = on > 0;
    all.indeterminate = on > 0 && on < boxes.length;
    detail.textContent = (on < boxes.length ? on + " of " : "") + total;
    check();
  };
  all.onchange = () => { for (const box of boxes) box.checked = all.checked; count(); };
  const rows = items.map((item, i) => {
    boxes[i].onchange = count;
    const day = new Date(item.date).toDateString() === new Date().toDateString() ? { timeStyle: "short" } : { month: "short", day: "numeric" };
    return make("li", { className: "item", hidden: i >= visible() }, make("label", {},
      boxes[i], make("b", {}, item.from || item.domain || "Unknown sender"), make("time", {}, date(item.date, day)), make("small", {}, item.subject)));
  });
  const more = make("button", { className: "more" }, "Show all " + items.length);
  const last = make("li", { hidden: items.length <= visible() }, more);
  more.onclick = () => { for (const row of rows) row.hidden = false; last.remove(); boxes[visible()].focus(); };
  ticks.push(boxes);
  detail.textContent = total;
  return make("ul", {}, make("li", { className: "change" }, make("label", {}, all, make("b", {}, title), detail)), ...rows, last);
}

/** Nothing is left to decide: one line says how it ended. */
const end = (status, result) => {
  clearInterval(timer);
  const text = ENDS[status] ?? local(result);
  fold(sc.title, text, status === "failed" ? "danger" : "");
  if (busy || touched) tell("The card \"" + sc.title + "\" is closed: " + text + (status === "done" || status === "cancelled" ? "" : own()));
  return text;
};

/** How the action ended, or nothing while it waits for the owner. Only the server knows: the first result just says how it began. */
async function outcome() {
  for (let tries = 0; tries < 20; tries++) {
    const { status, result } = JSON.parse((await call("action_status", { actionId: sc.actionId })).content[0].text);
    if (status === "pending") return "";
    if (status !== "executing") return end(status, result);
    head(sc.title, sc.ask, "Working", "active");
    await wait(2000);
  }
  return end("unknown", "no answer yet, look in Proton");
}
// A newer card, or the review page, may have answered.
const look = () => { if (!busy && !folded) outcome().catch(() => {}); };

const tick = () => {
  const left = Math.ceil((sc.expiresAt - Date.now()) / 60000);
  if (left > 0) return head(sc.title, sc.ask, left + " min to answer", left < 3 ? "warning" : "");
  end("expired");
};
const open = () => { tick(); if (!folded) timer = setInterval(tick, 15000); };

async function answer(tool, args) {
  busy = true;
  clearInterval(timer);
  for (const control of document.querySelectorAll("input,textarea,.button")) control.disabled = true;
  say("");
  head(sc.title, sc.ask, "Working", "active");
  let problem = "Not confirmed. Try again.";
  try { await call(tool, { actionId: sc.actionId, nonce, ...args }); } catch (error) { problem = error.message; }
  try {
    if (await outcome()) return;
  } catch { problem = "No answer from the server. Try again: it never runs twice."; }
  busy = false;
  for (const control of document.querySelectorAll("input,textarea,.button")) control.disabled = false;
  open();
  check();
  say(problem, "danger");
}

function draw() {
  facts($("fields"), sc.fields.map(({ label, value }) => [label, local(value)]));
  if (sc.draft) {
    $("editor").hidden = false;
    $("subject").value = sc.draft.subject;
    $("body").value = sc.draft.body;
    sc.draft = { subject: $("subject").value, body: $("body").value }; // Inputs change line breaks, which is no edit.
  }
  $("changes").hidden = !sc.changes.length;
  $("changes").replaceChildren(...sc.changes.map(group));
  $("save").hidden = !sc.canSaveDraft;
  $("card").oninput = () => { touched = true; check(); };
  $("card").onchange = share;
  $("confirm").textContent = sc.actionLabel;
  $("cancel").onclick = () => answer("cancel_action");
  $("save").onclick = () => answer(sc.confirmTool, { ...edits(), save_as_draft: true });
  $("confirm").onclick = () => answer(sc.confirmTool, { ...edits(), ...(ticks.flat().some((box) => !box.checked) ? { keep: kept() } : {}) });
}

app.ontoolcancelled = () => { if (!sc) fold("Nothing to confirm", "stopped before it was ready"); };
app.ontoolresult = async (result) => {
  if (sc) return; // A replay must not undo edits or bring back a settled card.
  const given = result.structuredContent;
  if (typeof given?.actionId !== "string") return fold("Nothing to confirm", result.content?.[0]?.text);
  sc = { ask: "", fields: [], changes: [], ...given }; // A card of an earlier version has no ask or changes.

  // Some clients leave _meta empty and hand it over elsewhere, or not at all.
  const key = ${JSON.stringify(NONCE_META_KEY)};
  const widget = globalThis.openai?.toolResponseMetadata;
  const mine = (r) => r?.structuredContent?.actionId === sc.actionId ? r._meta?.[key] : undefined;
  nonce = result._meta?.[key] ?? mine(widget?.mcp_tool_result) ?? mine(widget?.call_tool_result) ?? widget?.[key];

  // Show it while the server answers. An old card is about to fold, so it only gets its title.
  if (typeof nonce === "string" && sc.expiresAt > Date.now()) draw();
  head(sc.title, sc.ask, "Checking");
  $("card").inert = true;
  try { if (await outcome()) return; } catch { /* It works without an answer: the server runs an action only once. */ }
  finally { $("card").inert = false; }
  open();
  if (folded) return;
  for (const id of [sc.actionId, sc.replaces]) if (id) newest("proton-mail/" + id, sc.expiresAt, look);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) look(); });
  $("actions").hidden = false;

  if (typeof nonce !== "string") {
    say("This chat cannot carry your answer. Read it and answer in your browser.");
    $("cancel").hidden = true;
    $("confirm").textContent = "Review in browser";
    $("confirm").onclick = async () => {
      const opened = await app.openLink({ url: ${JSON.stringify(`${origin}/confirm/`)} + sc.actionId }).catch(() => ({ isError: true }));
      if (opened.isError) say("Open the review link in the chat instead.", "warning");
    };
  }
};
`;

export const cardHtml = (origin: string) =>
  framePage(origin, LOOK, { name: "Proton Mail confirmation", version: VERSION, style: CARD_STYLE, body: BODY, actions: ACTIONS, script: script(origin) });
