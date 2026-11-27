export const CARD_URI = "ui://proton-mail/confirm.html";
export const APP_SCRIPT_PATH = "/ui/mcp-app.js";
export const NONCE_META_KEY = "proton-mail/nonce";

// Fields the card shows. Every value is set with textContent, so text that came
// from an e-mail can never become markup or script in the card.
export type CardField = { label: string; value: string };

export type CardContent = {
  actionId: string;
  confirmTool: string;
  title: string;
  fields: CardField[];
  expiresAt: number;
};

export function cardHtml(origin: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Confirm</title>
<style>
  body { font: 14px system-ui, sans-serif; margin: 0; padding: 12px; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 8px 0; }
  dt { font-weight: 600; }
  dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  #status { margin-top: 8px; }
</style></head>
<body>
<h3 id="title">Waiting for the action…</h3>
<dl id="fields"></dl>
<button id="confirm" disabled>Confirm</button>
<div id="status"></div>
<script type="module">
  import { App } from ${JSON.stringify(origin + APP_SCRIPT_PATH)};
  const $ = (id) => document.getElementById(id);
  const app = new App({ name: "Proton Mail confirmation", version: "0.1.0" });
  let pending = null;
  app.ontoolresult = (result) => {
    const sc = result.structuredContent;
    // ChatGPT also exposes the hidden _meta as window.openai.toolResponseMetadata.
    const meta = result._meta ?? globalThis.openai?.toolResponseMetadata;
    const nonce = meta?.[${JSON.stringify(NONCE_META_KEY)}];
    if (!sc || typeof sc.actionId !== "string") {
      $("status").textContent = "This result has no action to confirm.";
      return;
    }
    $("title").textContent = String(sc.title);
    $("fields").replaceChildren(...(Array.isArray(sc.fields) ? sc.fields : []).flatMap((f) => [
      Object.assign(document.createElement("dt"), { textContent: String(f.label) }),
      Object.assign(document.createElement("dd"), { textContent: String(f.value) }),
    ]));
    if (typeof nonce !== "string") {
      $("status").textContent = "The client did not pass the confirmation code to this card.";
      return;
    }
    pending = { tool: String(sc.confirmTool), args: { actionId: sc.actionId, nonce } };
    $("confirm").disabled = false;
  };
  $("confirm").onclick = async () => {
    if (!pending) return;
    $("confirm").disabled = true;
    $("status").textContent = "Working…";
    try {
      const result = await app.callServerTool({ name: pending.tool, arguments: pending.args });
      $("status").textContent = result.content?.[0]?.text ?? (result.isError ? "Failed." : "Done.");
      pending = null;
    } catch (error) {
      // The request may not have reached the server; the server refuses a
      // second execution, so asking again is safe.
      $("status").textContent = "No answer from the server (" + String(error?.message ?? error) + "). You can try again.";
      $("confirm").disabled = false;
    }
  };
  await app.connect();
</script>
</body></html>`;
}
