import type { CardItem } from "./proton/mail";

export const CARD_URI = "ui://proton-mail/confirm.html";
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
  fields: CardField[];
  items: CardItem[];
  expiresAt: number;
  replaces?: string;
  editable?: boolean;
  canSaveDraft?: boolean;
  draft?: { subject: string; body: string };
};

// Styled with the host's variables (Claude passes colors, fonts and radii), with
// fallbacks for hosts that pass none. The background stays transparent so the
// card reads as part of the conversation.
const STYLE = `
:root { color-scheme: light dark; }
html, body { margin: 0; background: transparent; }
body {
  font-family: var(--font-sans, system-ui, sans-serif);
  font-size: var(--font-text-sm-size, 14px);
  line-height: var(--font-text-sm-line-height, 1.4);
  color: var(--color-text-primary, light-dark(#141413, #faf9f5));
}
.card { display: flex; flex-direction: column; gap: 12px; padding: 16px; container-type: inline-size; }
header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
header > div { min-width: 0; }
h2 { margin: 0; font-size: var(--font-heading-md-size, 16px); line-height: var(--font-heading-md-line-height, 1.4); font-weight: var(--font-weight-semibold, 600); }
.caption { margin: 0; font-size: var(--font-text-xs-size, 12px); color: var(--color-text-tertiary, light-dark(#73726c, #9c9a92)); }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 12px; margin: 0; }
dl:empty, ul:empty, .caption:empty { display: none; }
dt { color: var(--color-text-secondary, light-dark(#3d3d3a, #c2c0b6)); }
dd { margin: 0; overflow-wrap: anywhere; }
dd.long {
  grid-column: 1 / -1; white-space: pre-wrap; padding: 10px 12px;
  background: var(--color-background-secondary, light-dark(#f5f4ed, #262624));
  border-radius: var(--border-radius-md, 8px);
}
dd.clamped { max-height: calc(1.4em * 8 + 20px); overflow: hidden; }
.editor { display: flex; flex-direction: column; gap: 8px; }
.editor label { display: flex; flex-direction: column; gap: 4px; color: var(--color-text-secondary, light-dark(#3d3d3a, #c2c0b6)); font-size: var(--font-text-xs-size, 12px); }
.editor input, .editor textarea {
  font: inherit; font-size: var(--font-text-sm-size, 14px); color: inherit;
  background: var(--color-background-secondary, light-dark(#f5f4ed, #262624));
  border: var(--border-width-regular, 0.5px) solid var(--color-border-primary, light-dark(#1f1e1d66, #dedcd166));
  border-radius: var(--border-radius-md, 8px); padding: 8px 10px; box-sizing: border-box; width: 100%;
}
.editor textarea { resize: vertical; min-height: 120px; line-height: 1.4; }
ul {
  list-style: none; margin: 0; padding: 0;
  border: var(--border-width-regular, 0.5px) solid var(--color-border-tertiary, light-dark(#1f1e1d26, #dedcd126));
  border-radius: var(--border-radius-lg, 10px);
}
li + li { border-top: var(--border-width-regular, 0.5px) solid var(--color-border-tertiary, light-dark(#1f1e1d26, #dedcd126)); }
li label {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto; column-gap: 10px; align-items: center;
  min-height: 44px; padding: 6px 12px; box-sizing: border-box; cursor: pointer;
}
li input { grid-row: 1 / 3; width: 18px; height: 18px; margin: 0; accent-color: var(--color-text-primary, currentColor); }
.from, .subject { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.from { font-weight: var(--font-weight-medium, 500); }
.subject { grid-column: 2 / 4; color: var(--color-text-secondary, light-dark(#3d3d3a, #c2c0b6)); }
.date { font-size: var(--font-text-xs-size, 12px); color: var(--color-text-tertiary, light-dark(#73726c, #9c9a92)); }
li.off .from, li.off .subject { color: var(--color-text-tertiary, light-dark(#73726c, #9c9a92)); text-decoration: line-through; }
li.hidden { display: none; }
footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }
button { font: inherit; min-height: 44px; padding: 0 16px; border-radius: var(--border-radius-md, 8px); cursor: pointer; }
button:disabled { opacity: 0.5; cursor: default; }
button:focus-visible, li input:focus-visible, .editor input:focus-visible, .editor textarea:focus-visible { outline: 2px solid var(--color-ring-primary, light-dark(#141413b3, #faf9f5b3)); outline-offset: 2px; }
.primary {
  border: none; font-weight: var(--font-weight-semibold, 600);
  background: var(--color-background-inverse, light-dark(#141413, #faf9f5));
  color: var(--color-text-inverse, light-dark(#ffffff, #141413));
}
.secondary {
  background: transparent; color: inherit;
  border: var(--border-width-regular, 0.5px) solid var(--color-border-primary, light-dark(#1f1e1d66, #dedcd166));
}
.link { align-self: flex-start; min-height: 32px; padding: 0; border: none; background: none; color: var(--color-text-info, light-dark(#3266ad, #80aadd)); }
#status { padding: 10px 12px; border-radius: var(--border-radius-md, 8px); background: var(--color-background-secondary, light-dark(#f5f4ed, #262624)); }
#status[data-tone="success"] { background: var(--color-background-success, light-dark(#e9f1dc, #1b4614)); color: var(--color-text-success, light-dark(#265b19, #7ab948)); }
#status[data-tone="danger"] { background: var(--color-background-danger, light-dark(#f7ecec, #602a28)); color: var(--color-text-danger, light-dark(#7f2c28, #ee8884)); }
#status[data-tone="warning"] { background: var(--color-background-warning, light-dark(#f6eedf, #483a0f)); color: var(--color-text-warning, light-dark(#5a4815, #d1a041)); }
[hidden] { display: none !important; }
.skel { height: 12px; border-radius: var(--border-radius-xs, 4px); background: var(--color-background-secondary, light-dark(#f5f4ed, #262624)); animation: pulse 1.4s ease-in-out infinite; }
.skel.wide { width: 60%; height: 16px; }
@keyframes pulse { 50% { opacity: 0.5; } }
@media (prefers-reduced-motion: reduce) { .skel { animation: none; } }
@container (max-width: 360px) { .date { display: none; } .actions { width: 100%; } .actions button { flex: 1; } }
`;

export function cardHtml(origin: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Confirm</title>
<style>${STYLE}</style></head>
<body>
<main class="card" id="card" aria-busy="true">
  <div id="skeleton"><div class="skel wide"></div><p></p><div class="skel"></div><p></p><div class="skel"></div></div>
  <header>
    <div><h2 id="title"></h2><p class="caption" id="subtitle"></p></div>
    <button class="link" id="edit" hidden>Edit</button>
  </header>
  <dl id="fields"></dl>
  <div class="editor" id="editor" hidden>
    <label>Subject<input id="edit-subject" type="text" maxlength="300"></label>
    <label>Message<textarea id="edit-body" rows="8" maxlength="50000"></textarea></label>
  </div>
  <ul id="items" aria-label="Items in this action"></ul>
  <button class="link" id="more" hidden></button>
  <div id="status" role="status" hidden></div>
  <footer id="footer" hidden>
    <p class="caption" id="expires"></p>
    <div class="actions" id="actions">
      <button class="secondary" id="cancel" disabled>Cancel</button>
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
  const app = new App({ name: "Proton Mail confirmation", version: "0.3.0" }, {}, { autoResize: true });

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
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(${JSON.stringify(CARD_CHANNEL)}) : null;
  if (channel) channel.onmessage = (event) => {
    if (card && event.data?.replaced === card.sc.actionId) settle("replaced", "This card was replaced by a newer one.");
  };

  const formatDate = (iso) => {
    if (!iso) return "";
    const date = new Date(iso);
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
    const emptyBody = Boolean(card.sc.editable && card.editing && !$("edit-body").value.trim());
    $("confirm").disabled = (total > 0 && chosen === 0) || emptyBody;
    $("confirm").textContent = total > 0 && chosen < total ? "Confirm " + chosen + " of " + total : "Confirm";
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
    if (left <= 0) return settle("expired", "This card expired. Ask Claude to prepare it again.");
    const minutes = Math.ceil(left / 60000);
    $("expires").textContent = minutes > 1 ? "Expires in " + minutes + " min" : "Expires in under a minute";
  };

  const TONES = { done: "success", failed: "danger", expired: "warning", working: "" };

  // A final state: no more clicks, and the result stays on the card.
  function settle(state, message) {
    if (!card) return;
    card.state = state;
    clearInterval(timer);
    $("actions").hidden = state !== "working";
    $("edit").hidden = true;
    $("expires").textContent = "";
    $("edit-subject").disabled = true;
    $("edit-body").disabled = true;
    for (const box of document.querySelectorAll("#items input")) box.disabled = true;
    showStatus(TONES[state] ?? "", message);
  }

  const tellClaude = async (message) => {
    try {
      await app.updateModelContext({ content: [{ type: "text", text: message }] });
    } catch {
      // The host may not support it; the card still shows the result.
    }
  };

  function toggleEdit(open) {
    if (!card?.sc.editable) return;
    card.editing = open;
    $("editor").hidden = !open;
    $("edit").textContent = open ? "Preview" : "Edit";
    for (const node of document.querySelectorAll("[data-editable]")) node.hidden = open;
    if (!open) {
      for (const dd of document.querySelectorAll("[data-editable='Subject']")) dd.textContent = $("edit-subject").value;
      for (const dd of document.querySelectorAll("[data-editable='Message']")) dd.textContent = $("edit-body").value;
    }
    updateButtons();
  }

  function render(sc) {
    $("skeleton").hidden = true;
    $("card").removeAttribute("aria-busy");
    $("title").textContent = String(sc.title);
    $("subtitle").textContent = sendersLine(sc.items);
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
      const toggle = make("button", { className: "link", textContent: "Show the whole message" });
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
      const row = make("li", { className: index >= VISIBLE ? "hidden" : "" },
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
        for (const row of document.querySelectorAll("#items li.hidden")) row.classList.remove("hidden");
        $("more").hidden = true;
      };
    }
    $("footer").hidden = false;
  }

  app.ontoolresult = async (result) => {
    if (!context.theme) applyContext(app.getHostContext() ?? {});
    const sc = result.structuredContent;
    // ChatGPT also exposes the hidden _meta as window.openai.toolResponseMetadata.
    const meta = result._meta ?? globalThis.openai?.toolResponseMetadata;
    const nonce = meta?.[${JSON.stringify(NONCE_META_KEY)}];
    if (!sc || typeof sc.actionId !== "string") {
      $("skeleton").hidden = true;
      return showStatus("danger", "This result has no action to confirm.");
    }
    sc.fields = Array.isArray(sc.fields) ? sc.fields : [];
    sc.items = Array.isArray(sc.items) ? sc.items : [];
    card = { sc, nonce, selected: new Set(sc.items.map((item) => item.id)), state: "pending", editing: false };
    render(sc);
    if (typeof sc.replaces === "string") channel?.postMessage({ replaced: sc.replaces });
    if (typeof nonce !== "string") return settle("failed", "The client did not pass the confirmation code to this card.");

    // The card starts from scratch whenever the conversation is reopened, so
    // the server says whether this action already ran.
    try {
      const reply = await app.callServerTool({ name: "action_status", arguments: { actionId: sc.actionId } });
      const status = JSON.parse(reply.content?.[0]?.text ?? "{}");
      const finals = { done: "done", failed: "failed", cancelled: "cancelled", replaced: "replaced", expired: "expired" };
      if (finals[status.status]) return settle(finals[status.status], status.result || "This card expired. Ask Claude to prepare it again.");
      if (status.status === "executing") return settle("working", "Running…");
    } catch {
      // Without an answer the card stays usable; the server refuses a second run anyway.
    }
    updateButtons();
    tick();
    timer = setInterval(tick, 15000);
  };

  async function submit(saveAsDraft) {
    if (!card || card.state !== "pending") return;
    const { sc, nonce, selected } = card;
    const narrowed = sc.items.length > 0 && selected.size < sc.items.length;
    const args = {
      actionId: sc.actionId,
      nonce,
      ...(narrowed ? { ids: [...selected] } : {}),
      ...editedDraft(),
      ...(saveAsDraft ? { save_as_draft: true } : {}),
    };
    $("confirm").disabled = true;
    $("cancel").disabled = true;
    $("save-draft").disabled = true;
    showStatus("", "Working…");
    try {
      const result = await app.callServerTool({ name: sc.confirmTool, arguments: args });
      const message = result.content?.[0]?.text ?? (result.isError ? "Failed." : "Done.");
      settle(result.isError ? "failed" : "done", message);
      const verb = saveAsDraft ? "saved as a draft" : "confirmed";
      await tellClaude((result.isError ? "The owner " + verb + " \\"" + sc.title + "\\", and it failed: " : "The owner " + verb + " \\"" + sc.title + "\\": ") + message);
    } catch (error) {
      // The request may not have reached the server; the server refuses a
      // second execution, so asking again is safe.
      showStatus("danger", "No answer from the server (" + String(error?.message ?? error) + "). You can try again.");
      updateButtons();
    }
  }

  $("confirm").onclick = () => submit(false);
  $("save-draft").onclick = () => submit(true);

  $("cancel").onclick = async () => {
    if (!card || card.state !== "pending") return;
    $("confirm").disabled = true;
    $("cancel").disabled = true;
    $("save-draft").disabled = true;
    try {
      const result = await app.callServerTool({ name: "cancel_action", arguments: { actionId: card.sc.actionId, nonce: card.nonce } });
      const message = result.content?.[0]?.text ?? "Cancelled.";
      settle(result.isError ? "failed" : "cancelled", message);
      if (!result.isError) await tellClaude("The owner cancelled \\"" + card.sc.title + "\\". Nothing was changed.");
    } catch (error) {
      showStatus("danger", "No answer from the server (" + String(error?.message ?? error) + "). You can try again.");
      updateButtons();
    }
  };

  await app.connect();
  applyContext(app.getHostContext() ?? {});
</script>
</body></html>`;
}
