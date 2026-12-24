# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). The server (`package.json`) and the plugin manifests share one version.

## [Unreleased]

### Added

- An icon that Claude can show for the confirmation card.

### Changed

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

[Unreleased]: https://github.com/paulorsv01/proton-mail-mcp/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/paulorsv01/proton-mail-mcp/releases/tag/v0.6.0
