#!/bin/sh
# Builds the Claude upload zip from plugin/ and installs the same folder as a
# personal ChatGPT/Codex plugin (~/.codex/plugins plus ~/.agents/plugins/marketplace.json).
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$root/dist"
rm -f "$root/dist/proton-mail-claude.zip"
(cd "$root/plugin" && zip -qr "$root/dist/proton-mail-claude.zip" . -x '.DS_Store')
echo "Claude: $root/dist/proton-mail-claude.zip"

if [ "${1:-}" = "--install-chatgpt" ]; then
  dest="$HOME/.codex/plugins/proton-mail"
  mkdir -p "$HOME/.codex/plugins" "$HOME/.agents/plugins"
  rm -rf "$dest"
  cp -R "$root/plugin" "$dest"
  market="$HOME/.agents/plugins/marketplace.json"
  if [ -e "$market" ] && ! grep -q '"proton-mail"' "$market"; then
    echo "$market already exists; add the proton-mail entry by hand." >&2
    exit 1
  fi
  cat > "$market" <<'JSON'
{
  "name": "personal",
  "interface": { "displayName": "Pessoal" },
  "plugins": [
    {
      "name": "proton-mail",
      "source": { "source": "local", "path": "./.codex/plugins/proton-mail" },
      "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
      "category": "Productivity"
    }
  ]
}
JSON
  echo "ChatGPT: $dest, listed in $market"
fi
