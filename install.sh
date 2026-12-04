#!/bin/sh
# Bootstrap the calendar-versioned Mini Node Goblin release owned by this repository.
set -eu

REPOSITORY=${NODE_GOBLIN_REPOSITORY:-NightShaman/Node-Goblin}
VERSION=${NODE_GOBLIN_VERSION:-latest}
CONTROLLER=
NODE_ID=
TMP=
UPDATE=false
INSTALL_NODE=false
WITH_CODEX=false
WITH_CLAUDE=false
WITH_GEMINI=false
WITH_ANTIGRAVITY=false

usage() {
  cat >&2 <<'EOF'
usage: install.sh [--version YYYY.MM.DD[.N]] [--controller HOST:PORT] [--node-id ID] [--update] [--install-node] [--with-codex] [--with-claude] [--with-gemini] [--with-antigravity]

Installs the latest calendar-versioned Mini Node Goblin release by default.
Controller address and node ID are non-secret and may be supplied now or
configured later with: sudo node-goblin configure

--update upgrades an existing configured host and restarts its service. Run on
that host after draining work; service-owned child processes will be stopped.
--install-node authorizes system-wide Node.js 24 installation on Ubuntu if needed.
For interactive use, run a downloaded script with sudo, or put sudo before the
whole download pipeline (sudo sh -c 'curl ... | sh -s --'). Piping curl directly
into sudo can prevent the Node.js prompt from receiving terminal input.
EOF
}
while [ "$#" -gt 0 ]; do
  case "$1" in
    --update) UPDATE=true; shift ;;
    --install-node) INSTALL_NODE=true; shift ;;
    --with-codex) WITH_CODEX=true; shift ;;
    --with-claude) WITH_CLAUDE=true; shift ;;
    --with-gemini) WITH_GEMINI=true; shift ;;
    --with-antigravity) WITH_ANTIGRAVITY=true; shift ;;
    --version) VERSION=$2; shift 2 ;;
    --controller) CONTROLLER=$2; shift 2 ;;
    --node-id) NODE_ID=$2; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; exit 2 ;;
  esac
done

valid_version() {
  printf '%s\n' "$1" | grep -Eq '^[0-9]{4}\.[0-9]{2}\.[0-9]{2}(\.[1-9][0-9]*)?$'
}
if [ "$VERSION" != latest ] && ! valid_version "$VERSION"; then
  echo "version must be YYYY.MM.DD, YYYY.MM.DD.N, or latest" >&2
  exit 2
fi
if [ "$UPDATE" = true ] && { [ -n "$CONTROLLER" ] || [ -n "$NODE_ID" ]; }; then
  echo "--update preserves existing configuration; do not supply --controller or --node-id" >&2; exit 2
fi
if [ -n "$CONTROLLER" ] || [ -n "$NODE_ID" ]; then
  [ -n "$CONTROLLER" ] && [ -n "$NODE_ID" ] || { echo "--controller and --node-id must be supplied together" >&2; exit 2; }
fi
[ "$(id -u)" -eq 0 ] || { echo "Mini Node Goblin bootstrap must run as root" >&2; exit 1; }
for command in curl tar sha256sum; do command -v "$command" >/dev/null 2>&1 || { echo "$command is required" >&2; exit 1; }; done

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
if [ "$VERSION" = latest ]; then
  release_url="https://api.github.com/repos/$REPOSITORY/releases/latest"
  VERSION=$(curl -fsSL -H 'Accept: application/vnd.github+json' "$release_url" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\([^"]*\)".*/\1/p' | head -n 1)
  [ -n "$VERSION" ] || { echo "could not resolve the latest Node Goblin release" >&2; exit 1; }
  valid_version "$VERSION" || { echo "latest release has an invalid calendar version" >&2; exit 1; }
fi

NAME="node-goblin-$VERSION"
BASE="https://github.com/$REPOSITORY/releases/download/v$VERSION"
curl -fsSL "$BASE/$NAME.tar.gz" -o "$TMP/$NAME.tar.gz"
curl -fsSL "$BASE/$NAME.tar.gz.sha256" -o "$TMP/$NAME.tar.gz.sha256"
( cd "$TMP" && sha256sum -c "$NAME.tar.gz.sha256" )
tar -xzf "$TMP/$NAME.tar.gz" -C "$TMP"
set --
[ "$INSTALL_NODE" = false ] || set -- "$@" --install-node
[ "$WITH_CODEX" = false ] || set -- "$@" --with-codex
[ "$WITH_CLAUDE" = false ] || set -- "$@" --with-claude
[ "$WITH_GEMINI" = false ] || set -- "$@" --with-gemini
[ "$WITH_ANTIGRAVITY" = false ] || set -- "$@" --with-antigravity
if [ "$UPDATE" = true ]; then
  "$TMP/$NAME/deploy/update.sh" --source "$TMP/$NAME" "$@"
  exit 0
fi
"$TMP/$NAME/deploy/install.sh" --source "$TMP/$NAME" "$@"

if [ -n "$CONTROLLER" ]; then
  /usr/local/bin/node-goblin configure "$CONTROLLER" "$NODE_ID"
  /usr/local/bin/node-goblin connect
else
  echo "Next: sudo node-goblin configure"
fi
