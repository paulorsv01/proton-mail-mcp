# Proton Mail (plugin pessoal)

Plugin privado para o claude.ai e o ChatGPT que conecta ao servidor MCP em `https://mail.example.com/mcp` e traz duas skills.

## Usar

Instale o plugin e conecte o connector **proton**. Na autorização, cole o token do dono. Depois peça, por exemplo, "o que chegou de importante hoje?" ou "responde o último e-mail da loja". Para mudar qualquer coisa (enviar, responder, encaminhar, mover, marcar, etiquetar), o Claude ou o ChatGPT mostra um cartão no chat, e nada acontece até você clicar em **Confirmar**.

- `skills/proton-mail`: como buscar, ler e preparar mudanças.
- `skills/inbox-triage`: resumo e triagem da caixa de entrada.

## Dados

O conteúdo dos e-mails passa pelo seu Worker na Cloudflare (`mail.example.com`) e vai para o cliente que você conectou. A sessão da Proton fica no Durable Object do Worker. O plugin em si não guarda nada.
