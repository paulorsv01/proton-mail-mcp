# Security policy

This server holds a live Proton session and can read and send its owner's e-mail, so security reports get priority over everything else.

## Reporting a vulnerability

Please **do not open a public issue**. Report it privately through [GitHub's private vulnerability reporting](https://github.com/paulorsv01/proton-mail-mcp/security/advisories/new).

Include what an attacker needs, what they can reach (mail content, the Proton session, the owner's sign-in, sending), and the steps to reproduce. Never include real e-mail content, tokens or session data; a reproduction against the simulated Proton in `test/fake-proton.ts` is ideal.

This is a volunteer project. You should get a first answer within 7 days. Once a fix is released, the advisory is published with credit to you, unless you prefer otherwise.

## Supported versions

Only the latest commit on `main` is supported. Self-hosters should redeploy from `main` after a security fix.

## What is in scope

- Bypassing the owner's sign-in on `/authorize`, `/admin` or `/confirm/<id>`
- Getting an OAuth token to a redirect outside the allowed hosts
- Running a `confirm_*` action without the owner's click, or running one twice
- Reading the stored Proton session or key password from outside the Durable Object
- Mail content (untrusted input) that triggers actions, script execution in the confirmation card, or data leaks

Out of scope: Proton's own services, Cloudflare's platform, and attacks that need the owner's account at the sign-in provider or access to the owner's Cloudflare account.

## For self-hosters

- Whoever controls the account in `OWNER_ID` can read your mail. Protect it with two-factor authentication or a passkey.
- Leave the `ENROLL_OPEN` secret unset except while signing in.
- If you suspect a leak, revoke the session in **Proton → Security → Sessions** and change `SESSION_SECRET`, which signs every browser out.
