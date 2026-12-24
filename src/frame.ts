// The frame every card shares: one look, one connection to the chat and one way
// to step aside. A client opens a new card for each call of a tool that has one
// and never removes it, so a card that has nothing left to do folds into a line.
export const APP_SCRIPT_PATH = "/ui/mcp-app.js";

/** Two colors make a card its connector's own. The rest comes from the chat's theme. */
export type Brand = { icon: string; brand: string; tint: string };

export const frameStyle = ({ brand, tint }: Brand) => `
.card {
  --ink:var(--color-text-primary,light-dark(#141413,#faf9f5));
  --soft:var(--color-text-secondary,light-dark(#5e5d59,#b7b5ac));
  --line:var(--color-border-tertiary,light-dark(#e3e1da,#45443f));
  --paper:var(--color-background-primary,light-dark(#fff,#30302e));
  --wash:var(--color-background-secondary,light-dark(#f5f4ef,#262624));
  --brand:${brand}; --tint:${tint};
  display:flex; flex-direction:column; gap:16px; container-type:inline-size;
  padding:16px; border:1px solid var(--line); border-radius:14px;
  background:var(--paper); color:var(--ink); overflow-wrap:anywhere;
  font:14px/1.5 var(--font-sans,system-ui,sans-serif);
}
.card * { box-sizing:border-box }
.card :is(h1,p,dl,dd,ul) { margin:0 }
.card header { display:flex; align-items:center; gap:12px }
.card .icon { flex:none; display:grid; place-items:center; width:36px; height:36px; border-radius:10px; background:var(--tint); color:var(--brand) }
.card .icon svg { width:22px; height:22px }
.card .names { flex:1; min-width:0 }
.card h1 { font-size:16px; line-height:1.35; font-weight:600; letter-spacing:-.01em }
.card .names p { font-size:13px; color:var(--soft) }
.card .pill { flex:none; padding:3px 10px; border-radius:20px; background:var(--wash); color:var(--soft); font-size:12px; font-weight:550; font-variant-numeric:tabular-nums }
.card .pill[data-tone="active"] { background:var(--tint); color:var(--brand) }
.card dl { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:6px 16px; align-items:baseline }
.card dt { font-size:13px; color:var(--soft) }
.card dd { font-variant-numeric:tabular-nums }
.card ul { list-style:none; padding:0; border:1px solid var(--line); border-radius:10px }
.card li + li { border-top:1px solid var(--line) }
.card li label { display:grid; grid-template-columns:auto minmax(0,1fr); gap:0 12px; align-items:center; padding:10px 12px; cursor:pointer }
.card li small { font-size:13px; color:var(--soft) }
.card input[type=checkbox] { width:18px; height:18px; margin:0; accent-color:var(--brand) }
.card .notice { padding:10px 12px; border-radius:10px; background:var(--wash) }
.card .actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px }
.card .actions > :first-child:not(:last-child) { margin-right:auto }
.card .actions > .quiet:first-child:not(:last-child) { margin-left:-16px }
.card .button { min-height:44px; padding:8px 16px; border:1px solid var(--line); border-radius:10px; background:transparent; color:var(--ink); font:inherit; font-weight:550; cursor:pointer }
.card .button:hover:enabled { background:var(--wash) }
.card .button.quiet { border-color:transparent; color:var(--soft) }
.card .button.primary { border-color:transparent; background:var(--brand); color:light-dark(#fff,#141413) }
.card .button.danger { border-color:transparent; background:light-dark(#b3202c,#ff8d86); color:light-dark(#fff,#141413) }
.card .button:is(.primary,.danger):hover:enabled { filter:brightness(.93) }
.card :disabled { opacity:.5; cursor:default }
.card :focus-visible { outline:2px solid var(--brand); outline-offset:2px }
.card [data-tone="success"] { background:light-dark(#e4f7ec,#143d33); color:light-dark(#146c43,#95efd1) }
.card [data-tone="warning"] { background:light-dark(#fff1d9,#48341f); color:light-dark(#854400,#ffd7a6) }
.card [data-tone="danger"] { background:light-dark(#ffeef1,#49212e); color:light-dark(#972138,#ffb6c1) }
.card :is(.names p,.pill,dl,ul):empty,.card [hidden] { display:none !important }
@container (max-width:430px) { .card .actions .button { flex:1; margin:0 !important } }

/* Folded: one quiet line in the conversation, with no box around it. */
.card[data-folded] { padding:2px 0; border:0; background:none; gap:0 }
.card[data-folded] > :not(header),.card[data-folded] .pill { display:none !important }
.card[data-folded] header { gap:8px }
.card[data-folded] .icon { width:20px; height:20px; border-radius:6px }
.card[data-folded] .icon svg { width:13px; height:13px }
.card[data-folded] .names { display:flex; flex-wrap:wrap; gap:0 8px; align-items:baseline }
.card[data-folded] h1 { font-size:13px; font-weight:550 }
.card[data-folded][data-tone] { background:none; color:inherit }
.card[data-folded][data-tone="danger"] .names p { background:none; color:light-dark(#972138,#ffb6c1) }
`;

/** A card's page. `body` goes between the header and the notice, `script` runs with the names defined below. */
export const framePage = (origin: string, look: Brand, options: { name: string; version: string; style?: string; body: string; actions: string; script: string }) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark"><title>${options.name}</title>
<style>:root{color-scheme:light dark}body{margin:0}${frameStyle(look)}${options.style ?? ""}</style></head>
<body><main class="card" id="card" aria-busy="true">
<header><span class="icon">${look.icon}</span><div class="names"><h1 id="title">Loading…</h1><p id="subtitle"></p></div><span class="pill" id="pill" role="status"></span></header>
${options.body}
<div class="notice" id="notice" role="status" hidden></div>
<div class="actions" id="actions" hidden>${options.actions}</div>
</main><script type="module">
import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from ${JSON.stringify(origin + APP_SCRIPT_PATH)};
const $ = (id) => document.getElementById(id);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const make = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const app = new App({ name: ${JSON.stringify(options.name)}, version: ${JSON.stringify(options.version)} }, {}, { autoResize: true });
let chat = {}; // The theme, language and time zone of the chat.
const dress = (context = {}) => {
  chat = { ...chat, ...context };
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
};
app.onhostcontextchanged = dress;

/** The header: what this is about, a detail and the state. Text only, because names come from outside. */
const head = (title, subtitle = "", state = "", tone = "") => {
  $("card").removeAttribute("aria-busy");
  $("title").textContent = title;
  $("subtitle").textContent = subtitle;
  if ($("pill").textContent !== state) $("pill").textContent = state;
  $("pill").dataset.tone = tone;
};
const say = (text, tone = "") => {
  $("notice").hidden = !text;
  $("notice").dataset.tone = tone;
  $("notice").textContent = text;
};
const facts = (list, rows) => list.replaceChildren(...rows.filter(([, value]) => value).flatMap(([label, value, color]) => {
  const cell = make("dd", {}, value);
  if (color) { const swatch = make("span", { className: "swatch" }); swatch.style.background = color; cell.prepend(swatch); }
  return [make("dt", {}, label), cell];
}));

let folded = false; // For good: this card has nothing left to do.
const fold = (title, text = "", tone = "") => {
  folded = true;
  head(title, text);
  $("card").dataset.folded = "";
  if (tone) $("card").dataset.tone = tone;
};

async function call(name, args = {}) {
  const answer = await app.callServerTool({ name, arguments: args });
  if (answer.isError) throw new Error(answer.content?.[0]?.text ?? "No answer.");
  return answer;
}
/** What the assistant learns with the next message. */
const tell = (text) => app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => {});

/** Only the newest card about the same thing stays open. at: when the server answered. */
function newest(topic, at, give) {
  try {
    const channel = new BroadcastChannel(topic);
    channel.onmessage = ({ data }) => {
      if (data > at) { channel.close(); give(); }
      else if (data < at) channel.postMessage(at);
    };
    channel.postMessage(at);
  } catch { /* A client without channels keeps every card open. */ }
}
${options.script}
app.connect().then(() => dress(app.getHostContext()), () => fold("Card unavailable", "Ask in the chat instead."));
</script></body></html>`;
