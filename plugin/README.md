# Proton Mail (personal plugin)

A private plugin for Claude and ChatGPT. It connects to the MCP server at `https://mail.example.com/mcp` and adds two skills.

## Use it

In Claude, add the marketplace `paulorsv01/proton-mail-mcp` (Customize → Plugins → Add marketplace, with **Sync automatically** on), install **proton-mail** and connect its **proton** connector, pasting the owner token on the authorization page. Then ask, for example, "what important mail arrived today?" or "reply to the shop's last e-mail". To change anything (send, reply, forward, move, mark, label), the assistant shows a card in the chat, and nothing happens until you click **Confirm**.

- `skills/proton-mail`: how to search, read and prepare changes.
- `skills/inbox-triage`: an inbox summary and triage.

In Claude Code:

```
/plugin install proton-mail --marketplace paulorsv01/proton-mail-mcp
```

## Data

E-mail content passes through your Cloudflare Worker (`mail.example.com`) to the client you connected. The Proton session lives in the Worker's Durable Object. The plugin itself stores nothing.
