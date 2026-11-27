# Proton connector errors

Match the error text, then do what the row says.

| Error says | Cause | What to tell the owner |
|---|---|---|
| "sessão da Proton não existe ou expirou" | The Proton session was revoked or ran out | Sign in again: set the Worker secret `ENROLL_OPEN=1`, open `https://mail.example.com/admin`, scan the QR with the Proton app, then delete `ENROLL_OPEN` |
| "verificação humana" with a `verify.proton.me` link | Proton asked for a CAPTCHA | Open the link, solve it, then ask again. Show the link exactly as given |
| "contato … tem configurações próprias", "publica uma chave PGP", "assina mensagens externas" | The recipient needs encryption or signing this server does not build | Send that message from the Proton app |
| "No máximo 15 destinatários" | Too many recipients for one send | Split the recipients into smaller groups |
| "já foi confirmada" | The card was clicked twice | Nothing to do; the action ran once |
| "expirou" on a card | The card was older than 15 minutes | Prepare the action again |
| "Confira Enviados e Rascunhos" | A send failed after its draft was created | Check Sent and Drafts in Proton before preparing it again |
| "Pasta desconhecida" or "Etiqueta desconhecida" | The ID is not one of the owner's folders or labels | Call `list_folders` and use an ID from it |
| "A Proton recusou o pedido (HTTP …)" | Proton refused the request | Quote the message; for HTTP 429, wait a minute before asking again |
