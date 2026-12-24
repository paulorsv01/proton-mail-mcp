# Proton Mail plugin

A plugin for Claude and ChatGPT. It connects to your own deployment of the MCP server (see the [main README](../README.md#self-host)) and adds two skills. Before installing, set your server URL in `.mcp.json` and `mcp.json`.

## Use it

In Claude, add your fork as a marketplace, `<your-user>/proton-mail-mcp` (Customize → Plugins → Add marketplace, with **Sync automatically** on), install **proton-mail** and connect its **proton** connector, signing in as the owner on the authorization page. Then ask, for example, "what important mail arrived today?" or "reply to the shop's last e-mail". To change anything (send, reply, forward, or organize several messages at once), review the card or use the authenticated browser link. Nothing changes until you approve the action.

- `skills/proton-mail`: how to search, read and prepare changes.
- `skills/inbox-triage`: an inbox summary and triage.

In Claude Code:

```
/plugin install proton-mail --marketplace <your-user>/proton-mail-mcp
```

## Data

E-mail content passes through your own Cloudflare Worker to the client you connected. The Proton session lives in the Worker's Durable Object. The plugin itself stores nothing.
