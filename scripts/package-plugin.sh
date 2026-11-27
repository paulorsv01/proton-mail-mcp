#!/bin/sh
# Builds the Claude upload zip from plugin/.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$root/dist"
rm -f "$root/dist/proton-mail-claude.zip"
(cd "$root/plugin" && zip -qr "$root/dist/proton-mail-claude.zip" . -x '.DS_Store')
echo "Claude: $root/dist/proton-mail-claude.zip"
