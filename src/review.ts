// Shared by the sandboxed MCP App and the owner-authenticated review page.
export const MAIL_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="3"/><path d="m3 6 9 7 9-7"/></svg>`;

export function actionLabel(kind: string, scheduled: boolean) {
  switch (kind) {
    case "send": return scheduled ? "Schedule send" : "Send now";
    case "draft": return "Save draft";
    case "move": return "Move";
    case "label": return "Apply changes";
    case "mark": return "Mark";
    case "unsubscribe": return "Unsubscribe";
    default: return "Confirm";
  }
}

export const REVIEW_STYLE = `
.review {
  --ink: var(--color-text-primary, light-dark(#211e35,#f3f1fe));
  --soft: var(--color-text-secondary, light-dark(#625f76,#bcb9cf));
  --line: var(--color-border-tertiary, light-dark(#e5e3ed,#403d50));
  --paper: var(--color-background-primary, light-dark(#fff,#22212c));
  --wash: var(--color-background-secondary, light-dark(#f7f7fb,#2b2937));
  --brand: light-dark(#5b3bce,#bcacff);
  --tint: light-dark(#f0ecff,#393052);
  display:flex; flex-direction:column; gap:16px; container-type:inline-size;
  padding:clamp(14px,4vw,22px); border:1px solid var(--line); border-radius:18px;
  background:var(--paper); color:var(--ink); overflow-wrap:anywhere;
  font:14px/1.5 var(--font-sans,system-ui,sans-serif);
}
.review * { box-sizing:border-box }
.review :is(p,h1,h2,dl,dd,ul) { margin:0 }
.review header,.review .brand,.review .bar,.review .actions { display:flex; align-items:center; gap:10px }
.review header,.review .bar { justify-content:space-between; flex-wrap:wrap }
.review .brand { font-weight:650; letter-spacing:-.01em }
.review svg { width:34px; height:34px; padding:6px; border-radius:10px; background:var(--tint); color:var(--brand) }
.review :is(h1,h2) { font-size:20px; line-height:1.28; letter-spacing:-.03em; font-weight:650 }
.review .meta,.review dt,.review .caption { font-size:13px; color:var(--soft) }
.review .expiry { font-size:12px; padding:4px 9px; background:var(--wash); border-radius:20px; color:var(--soft); font-variant-numeric:tabular-nums }
.review .expiry[data-soon="true"] { color:light-dark(#854400,#ffd7a6); background:light-dark(#fff1d9,#48341f) }
.review dl { display:grid; grid-template-columns: max-content minmax(0,1fr); gap:7px 16px; align-items:baseline }
.review dt { font-weight:500 }
.review .long { grid-column:1/-1; white-space:pre-wrap; padding:14px; background:var(--wash); border-radius:12px; line-height:1.6 }
.review .editor { display:grid; gap:12px }
.review .editor label,.review form { display:grid; min-width:0; grid-template-columns:minmax(0,1fr); gap:8px }
.review form { gap:16px }
.review :is(input:not([type=checkbox]),textarea) { background:var(--wash); color:inherit; width:100%; border:1px solid var(--line); border-radius:10px; padding:11px; font:inherit }
.review textarea { min-height:144px; resize:vertical }
.review ul { list-style:none; padding:0; border:1px solid var(--line); border-radius:12px }
.review li { padding:0; border:0 }
.review li + li { border-top:1px solid var(--line) }
.review li label { display:grid; grid-template-columns:auto minmax(0,1fr); gap:0 12px; align-items:center; padding:10px 12px; cursor:pointer }
.review input[type=checkbox] { width:19px; height:19px; margin:0; accent-color:var(--brand) }
.review .actions { flex-wrap:wrap; justify-content:flex-end; padding-top:14px; margin:0; border-top:1px solid var(--line) }
.review button { cursor:pointer; min-height:44px; border:1px solid var(--line); background:var(--paper); color:inherit; padding:8px 15px; font:inherit; font-weight:550; border-radius:10px }
.review button.primary { background:var(--brand); color:light-dark(white,#21183e); border-color:transparent }
.review button.link { min-height:36px; padding:4px 6px; border:none; background:transparent; color:var(--brand) }
.review button.cancel { margin-right:auto; border-color:transparent; color:var(--soft) }
.review button:hover:enabled { background:var(--tint) }
.review button.primary:hover:enabled { background:light-dark(#4828b4,#d5c9ff) }
.review button:disabled { opacity:.5; cursor:default }
.review :focus-visible { outline:2px solid var(--brand); outline-offset:3px }
.review .status { border-radius:12px; padding:12px 14px; background:var(--wash) }
.review .ok,.review [data-tone="success"] { color:light-dark(#116248,#95efd1); background:light-dark(#e4f7f0,#143d33) }
.review .err,.review [data-tone="danger"] { color:light-dark(#972138,#ffb6c1); background:light-dark(#ffeef1,#49212e) }
.review [data-tone="warning"] { color:light-dark(#854400,#ffd7a6); background:light-dark(#fff1d9,#48341f) }
.review :is(dl,ul,.caption,.expiry):empty,.review [hidden] { display:none }
@container (max-width:410px) {
  .review .actions { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px }
  .review .actions .primary { grid-column:1/-1 }
  .review .actions button.cancel { margin:0; border-color:var(--line) }
  .review .actions:has(.primary:nth-child(2),[hidden]) .primary { grid-column:auto }
  .review dl { gap:6px 10px }
  .review :is(input:not([type=checkbox]),textarea) { font-size:16px }
}
`;
