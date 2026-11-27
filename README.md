# proton-mail-mcp

Um servidor MCP remoto e pessoal para a Proton Mail. Roda no Cloudflare Workers Free e serve de connector no claude.ai e no ChatGPT.

## Como funciona

- **Conectar:** o claude.ai ou o ChatGPT abre `/authorize`, e você cola o **token do dono**. O Worker guarda só o SHA-256 dele (secret `OWNER_TOKEN_SHA256`). Só redirects do `claude.ai` e do `chatgpt.com` recebem token.
- **Entrar na Proton:** a página `/admin` só existe com o secret `ENROLL_OPEN=1`; sem ele, responde 404. Ela pede o token e mostra um QR para o app da Proton (**Configurações → Entrar em outro dispositivo**). O Worker só aceita a conta `OWNER_EMAIL`. Depois de entrar, apague `ENROLL_OPEN`.
- **Sessão:** o Durable Object `Mailbox` guarda a sessão da Proton e a senha das chaves cifrada com a chave que a Proton guarda para essa sessão (local key, como a proton-cli). Revogar a sessão no painel da Proton inutiliza o que está guardado.
- **Leitura sem aprovação:**
  - `search_mail` (pastas do sistema ou as suas, por `folder_id`)
  - `read_mail` (com a lista de anexos) e `read_thread`
  - `get_attachment`: imagem, texto ou arquivo (PDF), até 8 MB
  - `list_folders`: suas pastas e etiquetas
  - `whoami`: confere a sessão e as chaves ao vivo
- **Mudanças só com clique:**
  - `prepare_send`, `prepare_reply`, `prepare_forward`, `prepare_draft`, `prepare_move`, `prepare_mark` (lida, não lida, estrela) e `prepare_label` não mudam nada. Mover, marcar e etiquetar valem para mensagens ou conversas inteiras. Tudo sai de `OWNER_EMAIL` na Proton. Elas mostram um cartão no chat.
  - O botão **Confirmar** chama `confirm_*` com um código de uso único. Uma ação nunca roda duas vezes.
- **Envio:** texto puro, para endereços da Proton (com criptografia ponta a ponta) e externos simples.
  - É recusado quando o contato tem configuração própria, o destinatário publica chave PGP ou a conta assina mensagens externas.
  - "Apagar" é sempre mover para a Lixeira.

O protocolo segue a [proton-cli v5.6.0](https://github.com/roman-16/proton-cli/tree/v5.6.0). A API da Proton não é oficial para terceiros.

## Rodar

```sh
npm install
npm test              # 30 testes no workerd, com vetores da proton-cli e uma Proton simulada
npm run build         # dry run
npm run vendor && npx wrangler deploy
```

Gere um token aleatório e publique só o hash dele: `printf %s "$TOKEN" | shasum -a 256 | cut -d" " -f1 | npx wrangler secret put OWNER_TOKEN_SHA256`. Abra e feche o `/admin` com `printf 1 | npx wrangler secret put ENROLL_OPEN` e `npx wrangler secret delete ENROLL_OPEN`. Para testes locais, os dois ficam em `.dev.vars`.

## Desligar

1. Revogue a sessão "Other" em **Proton → Segurança → Sessões**.
2. Desconecte o connector no claude.ai e no ChatGPT.
3. Se quiser, apague o Worker no painel da Cloudflare.

## Plugin (Claude e ChatGPT)

`plugin/` é um plugin privado com o connector, duas skills (`proton-mail` e `inbox-triage`) e o ícone. `./scripts/package-plugin.sh` gera `dist/proton-mail-plugin.zip`, o mesmo zip para os dois: o Claude lê `.claude-plugin/plugin.json` e `.mcp.json`, e o ChatGPT lê `plugin.json` e `mcp.json`.

- **Claude:** Customize → Plugins → Add → Upload plugin, com o zip. Depois conecte o connector **proton** na aba Connectors do plugin.
- **ChatGPT:** o connector é o custom MCP server em chatgpt.com/plugins apontando para `https://mail.example.com/mcp`, com o ícone `plugin/assets/icon.png`.
