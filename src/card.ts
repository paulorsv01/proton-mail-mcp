import { MAIL_ICON, REVIEW_STYLE } from "./review";
import type { CardItem } from "./proton/mail";

export const CARD_URI = "ui://proton-mail/confirm-v2.html";
export const APP_SCRIPT_PATH = "/ui/mcp-app.js";
export const NONCE_META_KEY = "proton-mail/nonce";
export const CARD_CHANNEL = "proton-mail-cards";

// Fields and items the card shows. Every value is set with textContent, so text
// that came from an e-mail can never become markup or script in the card.
export type CardField = { label: string; value: string; long?: boolean };

export type CardContent = {
  actionId: string;
  kind: string;
  confirmTool: string;
  title: string;
  actionLabel: string;
  fields: CardField[];
  items: CardItem[];
  expiresAt: number;
  replaces?: string;
  editable?: boolean;
  canSaveDraft?: boolean;
  draft?: { subject: string; body: string };
};

const STYLE = `
:root { color-scheme:light dark }
body { margin:0 }
${REVIEW_STYLE}
.review #heading { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:10px }
.review #heading:has(h2:empty) { display:none }
.review #edit { background:var(--tint); padding:6px 12px }
.review dd[data-editable="Subject"] { font-weight:600 }
.review #items label { grid-template-columns:auto minmax(0,1fr) auto }
.review #items input { grid-row:1/3 }
.review .from { font-weight:600 }
.review .subject { grid-column:2/4; color:var(--soft); font-size:13px }
.review .date { font-size:12px; color:var(--soft) }
.review .off { color:var(--soft); text-decoration:line-through }
.review #more,.review .expand { align-self:center }
.review .clamped { max-height:15em; overflow:hidden; mask-image:linear-gradient(black 85%,transparent) }
.review .expand { grid-column:1/-1; justify-self:start }
.review #selection { margin-bottom:-10px }
.review #skeleton { background:var(--wash); border-radius:10px; padding:16px }
.review #skeleton small { display:block; margin-top:4px; color:var(--soft) }
@container (max-width:325px) { .review .date { display:none } }
`;

export function cardHtml(origin: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Confirm</title>
<style>${STYLE}</style></head>
<body>
<main class="review" id="card" aria-busy="true">
  <header>
    <div class="brand">${MAIL_ICON}Proton Mail</div>
    <span class="expiry" id="expires"></span>
  </header>
  <div id="skeleton" role="status">Loading review…
    <small>If the card doesn't load, use the review link in the chat.</small>
  </div>
  <div id="heading">
    <div><h2 id="title"></h2><p class="caption" id="subtitle"></p></div>
    <button class="link" id="edit" aria-expanded="false" aria-controls="editor" hidden>Edit</button>
  </div>
  <dl id="fields"></dl>
  <div class="editor" id="editor" hidden>
    <label>Subject<input id="edit-subject" type="text" maxlength="300"></label>
    <label>Message<textarea id="edit-body" aria-describedby="body-error" rows="8" maxlength="50000"></textarea></label>
    <span role="alert" id="body-error" hidden>Enter a message before continuing.</span>
  </div>
  <div class="bar" id="selection" hidden>
    <span id="count" aria-live="polite"></span>
    <button class="link" id="select-all" aria-controls="items"></button>
  </div>
  <ul id="items" aria-label="Items in this action"></ul>
  <button class="link" id="more" hidden></button>
  <div class="status" id="status" role="status" hidden></div>
  <footer id="footer" hidden>
    <div class="actions" id="actions">
      <button class="cancel" id="cancel" disabled>Cancel</button>
      <button class="secondary" id="save-draft" hidden disabled>Save draft</button>
      <button class="primary" id="confirm" disabled>Confirm</button>
    </div>
  </footer>
</main>
<script type="module">
  import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from ${JSON.stringify(origin + APP_SCRIPT_PATH)};
  const $ = (id) => document.getElementById(id);
  const make = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const VISIBLE = 5;
  const app = new App({ name: "Proton Mail confirmation", version: "0.6.0" }, {}, { autoResize: true });

  let context = {};
  const applyContext = (changed) => {
    context = { ...context, ...changed };
    if (changed.theme) applyDocumentTheme(changed.theme);
    if (changed.styles?.variables) applyHostStyleVariables(changed.styles.variables);
    if (changed.styles?.css?.fonts) applyHostFonts(changed.styles.css.fonts);
  };
  app.onhostcontextchanged = applyContext;

  let card = null;
  let timer = null;

  // Cards from this connector share an origin, so a newer card that corrects
  // an older one tells it to stand down.
  let channel;
  try {
    channel = new BroadcastChannel(${JSON.stringify(CARD_CHANNEL)});
  } catch {
    // Storage may be unavailable in an isolated frame. Server state remains authoritative.
  }
  if (channel) channel.onmessage = (event) => {
    if (card && event.data?.replaced === card.sc.actionId) settle("replaced", "This card was replaced by a newer one.");
  };

  const formatDate = (iso) => {
    if (!iso) return "";
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return "";
    const options = { timeZone: context.timeZone };
    const sameDay = date.toDateString() === new Date().toDateString();
    try {
      return new Intl.DateTimeFormat(context.locale, sameDay ? { ...options, timeStyle: "short" } : { ...options, month: "short", day: "numeric" }).format(date);
    } catch {
      return date.toISOString().slice(0, 10);
    }
  };

  const sendersLine = (items) => {
    if (items.length <= VISIBLE) return "";
    const counts = new Map();
    for (const item of items) if (item.domain) counts.set(item.domain, (counts.get(item.domain) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const named = top.slice(0, 3).map(([domain, n]) => domain + " (" + n + ")").join(", ");
    const rest = top.length - 3;
    if (!named) return "";
    return "From " + named + (rest > 0 ? " and " + rest + " more" : "");
  };

  const editedDraft = () => {
    if (!card?.sc.editable || !card.sc.draft) return {};
    const subject = $("edit-subject").value;
    const body = $("edit-body").value;
    const changed = subject !== card.sc.draft.subject || body !== card.sc.draft.body;
    return changed ? { subject, body } : {};
  };

  const updateButtons = () => {
    if (!card || card.state !== "pending") return;
    const total = card.sc.items.length;
    const chosen = card.selected.size;
    const emptyBody = Boolean(card.sc.editable && card.sc.draft && !$("edit-body").value.trim());
    $("confirm").disabled = (total > 0 && chosen === 0) || emptyBody;
    const label = card.sc.actionLabel || (card.sc.kind === "draft" ? "Save draft" : "Confirm");
    $("confirm").textContent = total ? label + " (" + chosen + ")" : label;
    $("count").textContent = chosen + " of " + total + " selected";
    $("select-all").textContent = chosen === total ? "Clear selection" : "Select all";
    $("edit-body").setCustomValidity(emptyBody ? "Enter a message." : "");
    $("edit-body").setAttribute("aria-invalid", String(emptyBody));
    $("body-error").hidden = !emptyBody;
    $("cancel").disabled = false;
    if (card.sc.canSaveDraft) $("save-draft").disabled = emptyBody;
  };

  const showStatus = (tone, message) => {
    $("status").hidden = false;
    $("status").dataset.tone = tone;
    $("status").textContent = message;
  };

  const tick = () => {
    const left = card.sc.expiresAt - Date.now();
    if (left <= 0) return settle("expired", "This card expired. Ask for a new review.");
    const minutes = Math.ceil(left / 60000);
    $("expires").dataset.soon = String(minutes <= 2);
    $("expires").textContent = minutes > 1 ? "Expires in " + minutes + " min" : "Expires in under a minute";
  };

  const TONES = { done: "success", failed: "danger", expired: "warning", working: "" };

  // A final state: no more clicks, and the result stays on the card.
  function settle(state, message) {
    if (!card) return;
    card.state = state;
    clearInterval(timer);
    $("footer").hidden = true;
    $("selection").hidden = true;
    $("edit").hidden = true;
    $("expires").textContent = "";
    disableControls(true);
    showStatus(TONES[state] ?? "", message);
  }

  const tellHost = async (message) => {
    try {
      await app.updateModelContext({ content: [{ type: "text", text: message }] });
    } catch {
      // The host may not support it; the card still shows the result.
    }
  };

  function toggleEdit(open) {
    if (!card?.sc.editable) return;
    if (!open && !$("edit-body").reportValidity()) return;
    card.editing = open;
    $("edit").setAttribute("aria-expanded", String(open));
    $("editor").hidden = !open;
    $("edit").textContent = open ? "Preview" : "Edit";
    if (open) $("edit-subject").focus();
    for (const node of document.querySelectorAll("[data-editable]")) node.hidden = open;
    if (!open) {
      for (const dd of document.querySelectorAll("[data-editable='Subject']")) dd.textContent = $("edit-subject").value;
      for (const dd of document.querySelectorAll("[data-editable='Message']")) {
        dd.textContent = $("edit-body").value;
        dd.classList.remove("clamped");
      }
      document.querySelector(".expand[data-editable]")?.remove();
    }
    updateButtons();
  }

  function render(sc) {
    $("skeleton").hidden = true;
    $("card").removeAttribute("aria-busy");
    $("title").textContent = String(sc.title);
    $("subtitle").textContent = sc.kind === "draft" ? "Saves to Drafts without sending." : sendersLine(sc.items);
    $("selection").hidden = !sc.items.length;
    $("select-all").onclick = () => {
      if (card.state !== "pending") return;
      const select = card.selected.size !== sc.items.length;
      for (const box of document.querySelectorAll("#items input")) {
        if (box.checked !== select) box.click();
      }
    };
    $("fields").replaceChildren(...sc.fields.flatMap((f) => {
      const value = make("dd", { textContent: String(f.value), className: f.long ? "long" : "" });
      const label = make("dt", { textContent: String(f.label) });
      if (sc.editable && (f.label === "Subject" || f.label === "Message")) {
        label.dataset.editable = "label";
        value.dataset.editable = f.label;
      }
      if (f.long && String(f.value).split("\\n").length > 8) value.classList.add("clamped");
      return [label, value];
    }));
    for (const long of document.querySelectorAll("dd.clamped")) {
      const toggle = make("button", { className: "link expand", textContent: "Show full message" });
      if (sc.editable) toggle.dataset.editable = "toggle";
      toggle.onclick = () => { long.classList.remove("clamped"); toggle.remove(); };
      long.after(toggle);
    }
    if (sc.editable && sc.draft) {
      $("edit-subject").value = String(sc.draft.subject ?? "");
      $("edit-body").value = String(sc.draft.body ?? "");
      $("edit").hidden = false;
      $("edit").onclick = () => toggleEdit(!card.editing);
      $("edit-body").oninput = updateButtons;
    }
    if (sc.canSaveDraft) $("save-draft").hidden = false;
    $("items").replaceChildren(...sc.items.map((item, index) => {
      const box = make("input", { type: "checkbox", checked: true });
      box.onchange = () => {
        if (box.checked) card.selected.add(item.id); else card.selected.delete(item.id);
        row.classList.toggle("off", !box.checked);
        updateButtons();
      };
      const row = make("li", { hidden: index >= VISIBLE },
        make("label", {},
          box,
          make("span", { className: "from", textContent: String(item.from || item.domain || "Unknown sender") }),
          make("span", { className: "date", textContent: formatDate(item.date) }),
          make("span", { className: "subject", textContent: String(item.subject) }),
        ),
      );
      return row;
    }));
    if (sc.items.length > VISIBLE) {
      $("more").hidden = false;
      $("more").textContent = "Show all " + sc.items.length;
      $("more").onclick = () => {
        for (const row of document.querySelectorAll("#items li[hidden]")) row.hidden = false;
        $("more").hidden = true;
      };
    }
    $("footer").hidden = false;
  }

  app.ontoolresult = async (result) => {
    if (!context.theme) applyContext(app.getHostContext() ?? {});
    const sc = result.structuredContent;
    if (card) return; // A replay must not reset edits or revive a settled action.
    if (!sc || typeof sc.actionId !== "string") {
      $("card").removeAttribute("aria-busy");
      $("skeleton").hidden = true;
      return showStatus("danger", "This result has no action to confirm.");
    }
    // Some hosts deliver an empty result._meta and supply widget metadata separately.
    const key = ${JSON.stringify(NONCE_META_KEY)};
    const widget = globalThis.openai?.toolResponseMetadata;
    const matchingNonce = (r) => r?.structuredContent?.actionId === sc.actionId ? r._meta?.[key] : undefined;
    const nonce = result._meta?.[key] ?? matchingNonce(widget?.mcp_tool_result)
      ?? matchingNonce(widget?.call_tool_result) ?? widget?.[key];
    sc.fields = Array.isArray(sc.fields) ? sc.fields : [];
    sc.items = Array.isArray(sc.items) ? sc.items : [];
    card = { sc, nonce, selected: new Set(sc.items.map((item) => item.id)), state: "loading", editing: false };
    render(sc);
    disableControls(true);
    if (typeof sc.replaces === "string") channel?.postMessage({ replaced: sc.replaces });

    // The card starts from scratch whenever the conversation is reopened, so
    // the server says whether this action already ran.
    try {
      const reply = await app.callServerTool({ name: "action_status", arguments: { actionId: sc.actionId } });
      if (card.sc !== sc || card.state !== "loading") return;
      const status = JSON.parse(reply.content?.[0]?.text ?? "{}");
      const finals = { done: "done", failed: "failed", cancelled: "cancelled", replaced: "replaced", expired: "expired" };
      if (finals[status.status]) return settle(finals[status.status], status.result || "This card expired. Ask for a new review.");
      if (status.status === "executing") return settle("working", "Running…");
    } catch {
      // Without an answer the card stays usable; the server refuses a second run anyway.
    }
    if (card.sc !== sc || card.state !== "loading") return;
    if (typeof nonce !== "string" || nonce.length < 16 || nonce.length > 128) {
      return settle("failed", "This chat did not provide a confirmation code. Use the review link in the chat to continue.");
    }
    setBusy(false);
  };

  function disableControls(busy) {
    for (const control of document.querySelectorAll("#actions button, #edit, #select-all, #items input, #editor input, #editor textarea")) {
      control.disabled = busy;
    }
  }

  function setBusy(busy) {
    card.state = busy ? "working" : "pending";
    disableControls(busy);
    if (busy) clearInterval(timer);
    else {
      updateButtons();
      tick();
      if (card.state === "pending") timer = setInterval(tick, 15000);
    }
  }

  async function submit(saveAsDraft) {
    if (!card || card.state !== "pending" || $(saveAsDraft ? "save-draft" : "confirm").disabled) return;
    const { sc, nonce, selected } = card;
    const narrowed = sc.items.length > 0 && selected.size < sc.items.length;
    const args = {
      actionId: sc.actionId,
      nonce,
      ...(narrowed ? { ids: [...selected] } : {}),
      ...editedDraft(),
      ...(saveAsDraft ? { save_as_draft: true } : {}),
    };
    setBusy(true);
    showStatus("", "Working…");
    try {
      const result = await app.callServerTool({ name: sc.confirmTool, arguments: args });
      const message = result.content?.[0]?.text ?? (result.isError ? "Failed." : "Done.");
      settle(result.isError ? "failed" : "done", message);
      const verb = saveAsDraft ? "saved as a draft" : "confirmed";
      await tellHost((result.isError ? "The owner " + verb + " \\"" + sc.title + "\\", and it failed: " : "The owner " + verb + " \\"" + sc.title + "\\": ") + message);
    } catch {
      showStatus("danger", "No response. Check the review link for the latest status before retrying.");
      if (card.state === "working") setBusy(false);
    }
  }

  $("confirm").onclick = () => submit(false);
  $("save-draft").onclick = () => submit(true);

  $("cancel").onclick = async () => {
    if (!card || card.state !== "pending") return;
    setBusy(true);
    showStatus("", "Cancelling…");
    try {
      const result = await app.callServerTool({ name: "cancel_action", arguments: { actionId: card.sc.actionId, nonce: card.nonce } });
      const message = result.content?.[0]?.text ?? "Cancelled.";
      settle(result.isError ? "failed" : "cancelled", message);
      if (!result.isError) await tellHost("The owner cancelled \\"" + card.sc.title + "\\". Nothing was changed.");
    } catch {
      showStatus("danger", "No response. Check the review link for the latest status before retrying.");
      if (card.state === "working") setBusy(false);
    }
  };

  try {
    await app.connect();
    applyContext(app.getHostContext() ?? {});
  } catch {
    $("card").removeAttribute("aria-busy");
    $("skeleton").hidden = true;
    showStatus("warning", "Card unavailable. Use the review link in the chat.");
  }
</script>
</body></html>`;
}
