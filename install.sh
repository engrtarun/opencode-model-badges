#!/usr/bin/env sh
# model-badges one-line installer (macOS / Linux)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/engrtarun/opencode-model-badges/main/install.sh | sh
# Override with MODEL_BADGES_REPO / MODEL_BADGES_DIR environment variables.
set -eu
REPO="${MODEL_BADGES_REPO:-https://raw.githubusercontent.com/engrtarun/opencode-model-badges/main}"
REPO="${REPO%/}"
DIR="${MODEL_BADGES_DIR:-$HOME/.config/opencode/plugins/model-badges}"
FILES="index.ts lib.ts autobg.ts config.ts tui.tsx tui-runtime.ts package.json"

mkdir -p "$DIR"
for f in $FILES; do
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$REPO/$f" -o "$DIR/$f"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$DIR/$f" "$REPO/$f"
  else
    echo "Need curl or wget to download $f" >&2
    exit 1
  fi
  echo "  $f"
done

echo ""
echo "Installed model-badges to $DIR"
echo "Reload OpenCode: restart it, or touch ~/.config/opencode/opencode.jsonc:"
echo "  touch ~/.config/opencode/opencode.jsonc"
echo "Fallback engine (optional): copy fallback.ts to ~/.config/opencode/plugins/ and see README."
echo "TUI companion is included (tui.tsx + tui-runtime.ts) and loads automatically with the server part."
echo "Config + hot reload (optional): ~/.config/opencode/model-badges.json (see README)."
