# proton-mail-mcp

[![CI](https://github.com/paulorsv01/proton-mail-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/paulorsv01/proton-mail-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted remote MCP server for one Proton Mail account. Each owner deploys their own copy on Cloudflare Workers Free, and it serves as a connector for claude.ai, ChatGPT, and local MCP clients (Claude Code, Codex CLI).

You ask in the chat ("what important mail arrived today?", "reply to the shop's last e-mail"). Reads run directly; changes require your confirmation on a card or an authenticated review page.

> [!NOTE]
> This is an unofficial, community project. It is not affiliated with, endorsed by or supported by Proton AG. It uses Proton's private API, which can change without notice.

## How it works

- **Connect:** claude.ai, ChatGPT, or a local CLI (`localhost` / `127.0.0.1` callback) opens `/authorize`, where you sign in as the owner through your OpenID Connect provider and allow the client. Only the account in `OWNER_ID` gets in, and it stays signed in for 30 days in that browser. Only redirects to `claude.ai`, `chatgpt.com`, or loopback hosts receive a code.
- **Sign in to Proton:** `/admin` exists only while the secret `ENROLL_OPEN=1` is set; otherwise it answers 404. It needs the same sign-in and shows a QR code for the Proton app (**Settings → Sign in on another device**). The Worker accepts only the `OWNER_EMAIL` account. Delete `ENROLL_OPEN` after signing in.
- **Session:** the `Mailbox` Durable Object holds the Proton session and the key password, encrypted with the key Proton keeps for that session (local key, as in proton-cli). Revoking the session in Proton makes what is stored useless.
- **Watcher:** while a session exists, an alarm in `Mailbox` reads Proton's event stream every minute (`/core/v4/events`) and notes the IDs of messages that arrive in the Inbox, kept 7 days. It stores no senders or subjects: `whats_new` asks Proton for them when called. It stops by itself when the session ends; a failed check retries in 5 minutes.
- **Reads, no approval:**
  - `whats_new`: what arrived since a cursor, or what is still unread from the last 7 days, with the watcher's state
  - `search_mail`: messages or conversation threads (`group_by: "threads"`), system folders or custom `folder_id`, with `has_attachments` filter, `starred`, `labels`, and distinct `reply_to`
  - `read_mail` (with receiving alias `delivered_to`, `unsubscribe` info, and `attachment_list`) and `read_thread`
  - `get_attachment`: image, text or file (PDF), up to 8 MB
  - `list_folders`: system folders, custom folders, and labels with unread and total counts
  - `search_contacts`: contacts by name or e-mail, ordered by recency
  - `whoami`: checks the session and keys live
- **Changes, only with a click:**
  - `prepare_send`, `prepare_reply`, `prepare_forward` (carries original attachments by default), `prepare_draft`, `prepare_update_draft`, `prepare_send_draft`, `prepare_organize` (move, mark, star and label), and `prepare_unsubscribe` change nothing in Proton; they request a card from the host.
  - `prepare_organize` takes a list of changes, so one triage is one card: each change names messages or threads and what to do with them, for example `move_to: "archive"` with `mark: "read"`. A card holds up to 10 changes, 100 messages and 25 threads. The changes run in order, and if Proton refuses one, the card says which were done and which were not.
  - Sends, replies, forwards, and existing drafts support optional `send_at` scheduling (`DeliveryTime`) and `from` alias selection (replies and forwards default to the receiving alias).
  - The card's main button (for example, **Save draft** or **Send**) calls `confirm_*` with a single-use code. An action never runs twice. On send and draft cards you can edit the subject and the text, or click **Save draft** instead of sending; on organize cards you can untick items or whole changes.
  - A card with nothing left to decide folds into one line, such as "E-mail to ana@example.com · sent". A corrected `prepare_*` call with `replaces` retires the old card, which folds too. When a card loads again later, `action_status` says what happened.
  - If the host shows only text or the card lacks its confirmation code (the card then offers **Review in browser**), every `prepare_*` call returns a `/confirm/<actionId>` link on the Worker, protected by your sign-in (`HttpOnly; SameSite=Lax` session cookie + CSRF token), so you can review, edit, and confirm in a browser.
  - To diagnose a missing card, check `tools/list` for `_meta.ui.resourceUri` on `prepare_draft` and `resources/read` for `text/html;profile=mcp-app`. The [MCP Apps host](https://modelcontextprotocol.io/extensions/apps/overview) loads the UI and delivers the tool result over the bridge. Text and structured output alone do not establish whether it rendered. The draft preview is model-visible. The single-use code belongs only in private tool metadata. Never paste it into chat.
  - After upgrading, refresh the connector's tool list. New cards use `ui://proton-mail/confirm-v3.html`. Earlier resource links remain readable. When testing a host, distinguish a missing frame (check tool discovery and host rendering), a stuck loading message (check the module request and bridge initialization), and a missing confirmation code (check private metadata delivery). Never log the payload or the code.
  - The card uses the host's colors and fonts (Claude passes them), so it follows light and dark mode.
- **Sending:** plain text, to Proton addresses (end-to-end encrypted) and simple external addresses.
  - Refused when the contact has its own settings, the recipient publishes a PGP key, or the account signs external messages.
  - "Delete" always means moving to Trash.

The protocol follows [proton-cli v5.6.0](https://github.com/roman-16/proton-cli/tree/v5.6.0). Proton's API is not official for third parties.

## Self-host

You need a Cloudflare account with a domain on it, and a Proton account.

1. Fork this repository and clone your fork.
2. Identify the placeholders to replace after testing:
   - `wrangler.jsonc`: `mail.example.com` in `routes` and `MCP_RESOURCE`, and `OWNER_EMAIL` (the only Proton address the Worker will accept).
   - `plugin/.mcp.json` and `plugin/mcp.json`: the connector URL, `https://<your domain>/mcp`.
3. Install and test with the example configuration before changing the owner email:
   ```sh
   npm ci
   cp .dev.vars.example .dev.vars   # test-only values
   npm test                         # workerd tests, with proton-cli vectors and a simulated Proton
   npm run build                    # dry run
   ```
4. Choose [who signs you in](#who-signs-you-in) and set the values from step 2.
5. Deploy: `npx wrangler login`, then `npm run vendor && npx wrangler deploy`. Wrangler creates the KV namespace and the Durable Object. Set the secret that signs your browser session with `openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET` and, if your provider gave one, `npx wrangler secret put OIDC_CLIENT_SECRET`.
6. Sign in to Proton: open `/admin` with `printf 1 | npx wrangler secret put ENROLL_OPEN`, scan the QR code, then close it with `npx wrangler secret delete ENROLL_OPEN`.
7. Connect your clients (see [Plugin](#plugin-claude-and-chatgpt)).

### Who signs you in

Any [OpenID Connect](https://openid.net/developers/how-connect-works/) provider that supports the code flow with PKCE works. The Worker trusts it to say who you are, and only one account, yours, gets in.

1. Create a client (web application) with the redirect URI `https://<your domain>/auth/callback`. With Google, that is [Google Auth Platform → Clients](https://console.cloud.google.com/auth/clients).
2. In `wrangler.jsonc`, set `OIDC_ISSUER` to the provider's issuer (for Google, `https://accounts.google.com`) and `OIDC_CLIENT_ID` to the client's id. If the provider gives a client secret, it goes in the secret `OIDC_CLIENT_SECRET`.
3. Leave `OWNER_ID` as it is until the first deploy. Then open `/admin` as in step 6: the Worker refuses you and shows your account's id. Put that id in `OWNER_ID` and deploy again.

## Updates

Deploy new code to the same Worker. Keep the MCP URL, owner email,
OAuth KV namespace and Mailbox Durable Object binding unchanged.
A routine deploy preserves both the client grants and the mailbox session.
Keep enrollment closed. Open it only to replace an expired or revoked
Proton session. Disconnecting a client and signing out of Proton are
separate actions.

### From 0.6.0

`prepare_move`, `prepare_mark` and `prepare_label` became `prepare_organize`: refresh the connector's tool list and update the plugin. Moves, marks and labels that were waiting for a click during the upgrade show as expired; ask for them again.

The owner token is gone. Choose [who signs you in](#who-signs-you-in), set `SESSION_SECRET`, deploy, and delete the old secret with `npx wrangler secret delete OWNER_TOKEN_SHA256`. Connected clients and the Proton session keep working.

## Shut down

1. Revoke the "Other" session in **Proton → Security → Sessions**.
2. Disconnect the connector in claude.ai and ChatGPT.
3. Optionally, delete the Worker in the Cloudflare dashboard.

## Plugin (Claude and ChatGPT)

`plugin/` is a plugin with the connector, two skills (`proton-mail` and `inbox-triage`) and the icon. `./scripts/package-plugin.sh` builds `dist/proton-mail-plugin.zip` for uploads, one zip for both: Claude reads `.claude-plugin/plugin.json` and `.mcp.json`, and ChatGPT reads `plugin.json` and `mcp.json`. The icon's source image, made with GPT image generation, is `plugin/assets/source/icon-generated.png`.

- **Claude:** the repository is a marketplace (`.claude-plugin/marketplace.json`). Customize → Plugins → Add marketplace → `<your-user>/proton-mail-mcp` (your fork, so the connector URL is yours), with **Sync automatically** on, then install **proton-mail**. A `git push` to main updates the plugin; no zip. Then connect the **proton** connector on the plugin's Connectors tab.
- **ChatGPT:** the connector is the custom MCP server at chatgpt.com/plugins pointing to `https://<your domain>/mcp`, with the icon `plugin/assets/icon.png`.

## Contributing

Bug reports, ideas and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup (no Cloudflare or Proton account needed to run the tests), and see the [open issues](https://github.com/paulorsv01/proton-mail-mcp/issues). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Security

This server holds a live mailbox session. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), never in a public issue.

## License

[MIT](LICENSE). Thanks to Roman for [proton-cli v5.6.0](https://github.com/roman-16/proton-cli/tree/v5.6.0), the protocol reference and source of the [MIT-licensed key fixtures](test/fixtures/LICENSE).
