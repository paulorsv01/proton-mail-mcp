# Contributing

Thanks for helping. Bug reports, docs fixes and features are all welcome. Issues labeled [`good first issue`](https://github.com/paulorsv01/proton-mail-mcp/labels/good%20first%20issue) are a good place to start.

Be kind and assume good intent. Security problems go through [SECURITY.md](SECURITY.md), never a public issue.

## Before you start

- **Open an issue first** for anything bigger than a small fix, so we can agree on the approach before you write it.
- **One mailbox per deployment** is a design choice: each owner runs their own Worker. Multi-tenant hosting is out of scope.
- **Every change to the mailbox waits for a click.** New write tools follow the `prepare_*` → card → `confirm_*` flow, and reads never change state.
- **Proton's API is unofficial.** The protocol follows [proton-cli](https://github.com/roman-16/proton-cli). Link the proton-cli code or Proton client behavior you based a protocol change on.

## Set up

You need Node.js 22 or newer (see `.nvmrc`). No Cloudflare or Proton account is needed to develop: the tests run in `workerd` against a simulated Proton.

```sh
git clone https://github.com/<you>/proton-mail-mcp.git
cd proton-mail-mcp
npm ci
cp .dev.vars.example .dev.vars   # test-only values, never deployed
npm run typecheck
npm test
npm run build                    # wrangler dry run
```

## Project layout

| Path | What it holds |
|---|---|
| `src/index.ts` | Worker entry: OAuth provider, routes, MCP endpoint |
| `src/auth.ts` | `/authorize`, `/admin` sign-in and the `/confirm/<id>` page |
| `src/signin.ts`, `src/seal.ts` | The owner's sign-in and browser session |
| `src/mcp.ts` | MCP tools and their schemas |
| `src/card.ts` | The confirmation card (MCP app) |
| `src/frame.ts` | The look every card shares and its connection to the chat |
| `src/mailbox.ts` | `Mailbox` Durable Object: session, watcher, pending actions |
| `src/proton/` | Proton protocol: API calls, keys, events, mail encryption |
| `test/` | Tests and `fake-proton.ts`, the simulated Proton |
| `plugin/` | Claude and ChatGPT plugin: manifests, connector, skills |

## Making a change

1. Branch from `main`.
2. Add or update a test that fails without your change. Tests talk to `test/fake-proton.ts`, never to the real Proton.
3. Run `npm run typecheck`, `npm test` and `npm run build`. CI runs the same.
4. If you changed `plugin/`, run `claude plugin validate .` when you have the Claude CLI.
5. Update the README or the skills in `plugin/skills/` when tool behavior changes, and add a line under **Unreleased** in [CHANGELOG.md](CHANGELOG.md).

## Commits

- Format: `type(scope): description`, for example `fix(mail): keep link targets in newsletter text`. Types: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `ci`.
- Body: a short paragraph on why, then bullets on what changed, then a `Validation:` line with what you actually ran.
- Every commit should build and pass the tests on its own, so `git bisect` keeps working.
- Signed commits are welcome but not required.

## Pull requests

- Keep each PR to one topic, and fill in the template.
- Never paste real e-mail content, addresses, tokens or session data into issues, PRs, tests or logs. Use the fake account's data.
- A maintainer reviews when time allows. This is a volunteer project, so a short wait is normal.

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
