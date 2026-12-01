# Shared package preflight. Source this file; do not execute it.
package_node_supported() {
  node_version=$(node -p 'process.versions.node' 2>/dev/null) || return 1
  printf '%s\n' "$node_version" | grep -Eq '^24\.[0-9]+\.[0-9]+$'
}

confirm_package_node_install() (
  # The bootstrap's stdin may still carry shell source.
  exec 3<>/dev/tty
  [ -t 3 ] || exit 1
  printf 'Mini requires Node.js 24.x. Install or replace Node.js system-wide using NodeSource APT? [y/N] ' >&3
  IFS= read -r answer <&3 || exit 1
  case "$answer" in
    [yY]|[yY][eE][sS]) exit 0 ;;
    *) exit 1 ;;
  esac
) 2>/dev/null

provision_package_node() (
  export DEBIAN_FRONTEND=noninteractive
  apt-get update || exit 1
  apt-get install -y ca-certificates curl gnupg || exit 1
  key_dir=$(mktemp -d) || exit 1
  trap 'rm -rf "$key_dir"' EXIT
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o "$key_dir/source.key" || exit 1
  gpg --batch --dearmor -o "$key_dir/nodesource.gpg" "$key_dir/source.key" || exit 1
  install -d -m 0755 /etc/apt/keyrings || exit 1
  install -m 0644 "$key_dir/nodesource.gpg" /etc/apt/keyrings/nodesource.gpg || exit 1
  printf '%s\n' 'deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main' >"$key_dir/nodesource.list" || exit 1
  install -m 0644 "$key_dir/nodesource.list" /etc/apt/sources.list.d/nodesource.list || exit 1
  apt-get update || exit 1
  versions=$(apt-cache madison nodejs) || exit 1
  version=$(printf '%s\n' "$versions" | awk -F ' *\\| *' '
    $2 ~ /^24\./ && $3 ~ /^https:\/\/deb\.nodesource\.com\/node_24\.x / { print $2; exit }
  ')
  [ -n "$version" ] || { echo "No Node.js 24 package found in the NodeSource APT repository." >&2; exit 1; }
  apt-get install -y --allow-downgrades "nodejs=$version"
) </dev/null

ensure_package_node() {
  package_node_supported && return 0
  if [ "$1" != / ]; then
    echo "Staging requires Node.js 24.x on PATH. Staging cannot provision the host runtime." >&2
  elif ! grep -Eq '^ID=(ubuntu|"ubuntu")$' /etc/os-release 2>/dev/null ||
       ! command -v apt-get >/dev/null || ! command -v apt-cache >/dev/null; then
    echo "Automatic Node.js installation requires Ubuntu with APT." >&2
  elif [ "$2" = true ] || confirm_package_node_install; then
    if ! provision_package_node; then
      echo "System-wide Node.js 24 installation failed. Review the APT output before retrying." >&2
    elif package_node_supported; then
      return 0
    else
      echo "Node.js installation finished, but the runtime selected on PATH is still missing, broken, or outside 24.x." >&2
    fi
  else
    echo "Node.js installation requires terminal consent or explicit --install-node for unattended Ubuntu runs." >&2
  fi
  echo "Install Node.js 24.x manually for your distribution, check 'command -v node' and 'node --version' on the installer and service PATH, then rerun Mini installation." >&2
  return 1
}

validate_package() {
  package=$1
  for asset in VERSION package.json cli.mjs node-goblin.mjs index.mjs \
    deploy/install.sh deploy/update.sh deploy/uninstall.sh deploy/node-goblin deploy/burrow-host-gateway.service \
    deploy/gateway.env.example deploy/package-common.sh deploy/service-common.sh; do
    [ -f "$package/$asset" ] && [ -s "$package/$asset" ] && [ ! -L "$package/$asset" ] || {
      echo "Incomplete package: $asset" >&2; return 1;
    }
  done
  # Runtime packages are copied and installed as authority. Reject links anywhere
  # in that tree rather than validating only a manually maintained leaf list.
  if [ -n "$(find "$package/lib" "$package/deploy" -type l -print -quit)" ]; then
    echo "Incomplete package: symbolic links are not allowed" >&2; return 1
  fi
  for module in "$package/"*.mjs "$package/lib/"*.mjs; do
    [ -f "$module" ] && [ ! -L "$module" ] || {
      echo "Incomplete package: $module" >&2; return 1;
    }
    node --check "$module" || return 1
  done
  # Syntax checks cannot detect a missing relative import. Import the public,
  # side-effect-free entry point so Node resolves the complete runtime graph.
  node --input-type=module -e 'import { pathToFileURL } from "node:url"; await import(pathToFileURL(process.argv[1]))' "$package/index.mjs" || {
    echo "Incomplete package: runtime dependency graph does not load" >&2; return 1
  }
  node --input-type=module -e '
    import fs from "node:fs";
    const root = process.argv[1];
    const metadata = JSON.parse(fs.readFileSync(`${root}/package.json`, "utf8"));
    const version = fs.readFileSync(`${root}/VERSION`, "utf8").trim();
    if (metadata.type !== "module" || metadata.version !== version || !/^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/.test(version)) process.exit(1);
  ' "$package" || {
    echo "Incomplete package: invalid or inconsistent package metadata" >&2; return 1
  }
}
