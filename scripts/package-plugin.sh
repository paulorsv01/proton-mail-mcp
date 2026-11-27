#!/bin/sh
# Builds dist/proton-mail-plugin.zip from plugin/. The same zip serves Claude
# (.claude-plugin/plugin.json, .mcp.json) and ChatGPT (plugin.json, mcp.json).
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$root/dist"
rm -f "$root/dist/proton-mail-plugin.zip"
(cd "$root/plugin" && zip -qr "$root/dist/proton-mail-plugin.zip" . -x '.DS_Store' 'assets/source/*')
echo "$root/dist/proton-mail-plugin.zip"
