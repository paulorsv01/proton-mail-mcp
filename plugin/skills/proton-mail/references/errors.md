# Proton connector errors

Match the error text, then do what the row says.

| Error says | Cause | What to tell the owner |
|---|---|---|
| "There is no Proton session, or it expired" | The Proton session was revoked or ran out | Sign in again: set the Worker secret `ENROLL_OPEN=1`, open `/admin` on your Worker, scan the QR code with the Proton app, then delete `ENROLL_OPEN` |
| "Proton asked for human verification" with a `verify.proton.me` link | Proton asked for a CAPTCHA | Open the link, solve it, then ask again. Show the link exactly as given |
| "has its own sending settings", "publishes its own PGP key", "signs external messages" | The recipient needs encryption or signing this server does not build | Send that message from the Proton app |
| "cannot send from this account" | Requested `from` alias is not enabled for sending | Show the available sending addresses listed in the error |
| "This message is not a draft" | `prepare_update_draft` or `prepare_send_draft` was given a non-draft ID | Look up the draft in `search_mail(folder: "drafts")` |
| "Scheduled send_at" | Schedule time is in the past (< 1 min) or > 90 days away | Ask for a valid future timestamp with timezone |
| "only offers a web unsubscribe page" | The list has only a browser link, no one-click or mailto | Show the link so the owner can open it if they want |
| "no unsubscribe header" | The message is not from a mailing list with `List-Unsubscribe` | Offer to archive, trash, or move it to spam instead |
| "At most 15 recipients" | Too many recipients for one send | Split the recipients into smaller groups |
| "already confirmed" | The card was clicked twice | Nothing to do; the action ran once |
| "was cancelled" | The owner clicked Cancel on the card | Nothing changed; prepare it again only if the owner asks |
| "replaced by a newer one" | A corrected card replaced this one | Use the newer card |
| "The action expired" | The card was older than 15 minutes, or the server was upgraded | Prepare the action again |
| "Check Sent and Drafts" | A send failed after its draft was created | Check Sent and Drafts in Proton before preparing it again |
| "Done: … Not done: …" | Proton refused one of the changes on an organize card, and the ones after it did not run | Say both parts; offer to prepare what was not done in one new card |
| "One card holds up to" | Too many messages or threads in one `prepare_organize` | Prepare the first part now and the rest after the owner answers |
| "Unknown folder" or "Unknown label" | The ID is not one of the owner's folders or labels | Call `list_folders` and use an ID from it |
| "The watcher has not read Proton recently" | The minute-by-minute check failed or stopped | Say the list may be incomplete, use `search_mail`, and report `watcher.error` if present |
| "Proton refused the request (HTTP …)" | Proton refused the request | Quote the message; for HTTP 429, wait a minute before asking again |
