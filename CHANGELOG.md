# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). The server (`package.json`) and the plugin manifests share one version.

## [Unreleased]

## [0.7.0] - 2026-12-24

### Added

- An icon that Claude can show for the confirmation card.

### Changed

- **Breaking:** `prepare_organize` replaces `prepare_move`, `prepare_mark` and `prepare_label`. It takes a list of changes, so one triage is one card with one button. If a change fails, the result says which were done and which were not. Actions of the old tools still waiting during the upgrade expire.
- New design for the cards and the browser review page: what the action is about, one question, the time left to answer, and the text to edit always open.
- A card with nothing left to decide folds into one line: sent, cancelled, expired or replaced. A failed `prepare_*` call folds into one line with the reason.
- What you rewrite or untick on a card reaches the assistant when that card is replaced, expires or fails, so a new card can start from it.
- Results are short, such as "archived, marked as read". Cards show scheduled times in the chat's time zone.
- Without its confirmation code, a card offers to open the review page.
- **Breaking:** you sign in through an OpenID Connect provider instead of pasting an owner token. Set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OWNER_ID` and the secret `SESSION_SECRET`. Connected clients and the Proton session keep working.

## [0.6.0] - 2026-12-13

First public release, under the MIT license.

### Added

- Remote MCP server for one Proton Mail account on Cloudflare Workers Free, with its own OAuth (owner token kept only as SHA-256) and Proton sign-in by QR code at `/admin`.
- Reads without approval: `whats_new`, `search_mail` (messages or threads), `read_mail`, `read_thread`, `get_attachment`, `list_folders`, `search_contacts`, `whoami`.
- Changes only after a click on a confirmation card: send, reply, forward, drafts, scheduled sending, move, mark, star, label and unsubscribe, with alias selection.
- `/confirm/<id>` page for CLI clients without cards (Claude Code, Codex CLI).
- Arrivals watcher on Proton's event stream, kept 7 days.
- Plugin for Claude and ChatGPT with the `proton-mail` and `inbox-triage` skills; the repository doubles as a Claude plugin marketplace.
- Self-hosting guide, contributing guide, security policy, issue templates and CI.

[Unreleased]: https://github.com/paulorsv01/proton-mail-mcp/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/paulorsv01/proton-mail-mcp/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/paulorsv01/proton-mail-mcp/releases/tag/v0.6.0
