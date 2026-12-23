#!/bin/sh
# Builds the collector's macOS installer package for Jamf (ADR 0014).
#
# Usage: packages/collector/packaging/build-pkg.sh <version> <out.pkg>
#
# Optional environment, set by the release workflow:
#   PKG_ARCH           arm64 (default) or x64, for the downloaded Node
#   PKG_NODE           a Node 24 darwin binary to ship instead of downloading
#   PKG_SIGN_IDENTITY  Developer ID Installer identity. Unset means unsigned,
#                      which is fine to inspect and not fine to ship.
#   PKG_KEYCHAIN       keychain that holds that identity
#   PKG_CATALOG        the catalog JSON of names sent at L1 (ADR 0015). It is
#                      Freshworks's list, so it is never in the repo. Unset
#                      means no catalog: every skill and MCP name is masked.
set -eu

# Pinned Node 24 LTS. Bump the version and both hashes together, from
# https://nodejs.org/dist/v<version>/SHASUMS256.txt.
NODE_VERSION=24.23.0
NODE_SHA256_ARM64=fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6
NODE_SHA256_X64=fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666

if [ $# -ne 2 ]; then
  echo "Usage: $0 <version> <out.pkg>" >&2
  exit 2
fi
version=$1
out=$2
case $version in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *)
    echo "Version must look like 1.2.3, got '$version'." >&2
    exit 2
    ;;
esac

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/fwcoach-pkg.XXXXXX")
trap 'rm -rf "$work"' EXIT

support="$work/root/Library/Application Support/fwcoach"
agents="$work/root/Library/LaunchAgents"
mkdir -p "$support" "$agents"

if [ -n "${PKG_NODE:-}" ]; then
  case $("$PKG_NODE" --version) in
    v24.*) ;;
    *)
      echo "PKG_NODE must be Node 24. Got $("$PKG_NODE" --version)." >&2
      exit 1
      ;;
  esac
  cp "$PKG_NODE" "$support/node"
else
  arch=${PKG_ARCH:-arm64}
  case $arch in
    arm64) sha=$NODE_SHA256_ARM64 ;;
    x64) sha=$NODE_SHA256_X64 ;;
    *)
      echo "PKG_ARCH must be arm64 or x64, got '$arch'." >&2
      exit 2
      ;;
  esac
  name=node-v$NODE_VERSION-darwin-$arch
  curl -fsSL -o "$work/$name.tar.gz" "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.gz"
  echo "$sha  $work/$name.tar.gz" | shasum -a 256 -c -
  tar -xzf "$work/$name.tar.gz" -C "$work" "$name/bin/node"
  # Copied as is. Node's own Developer ID signature is what notarization checks.
  cp "$work/$name/bin/node" "$support/node"
fi

# The collector's dist plus production dependencies only. --legacy because
# the workspace does not set inject-workspace-packages, same as the Dockerfile.
(
  cd "$repo"
  pnpm --filter "@fwcoach/collector..." build
  pnpm --filter @fwcoach/collector deploy --prod --legacy "$work/app"
)
# pnpm hoists a link from the deploy back to the collector's source folder.
# Nothing resolves through it, and on an engineer's Mac it would dangle.
rm -f "$work/app/node_modules/.pnpm/node_modules/@fwcoach/collector"
mv "$work/app" "$support/app"
broken=$(find -L "$support/app" -type l)
if [ -n "$broken" ]; then
  echo "The deployed app has broken symlinks:" >&2
  echo "$broken" >&2
  exit 1
fi

cp "$here/launch-agent.sh" "$support/launch-agent.sh"
if [ -n "${PKG_CATALOG:-}" ]; then
  cp "$PKG_CATALOG" "$support/catalog.json"
  chmod 644 "$support/catalog.json"
fi
cp "$here/com.fwcoach.collector.plist" "$agents/com.fwcoach.collector.plist"
chmod 755 "$support/node" "$support/launch-agent.sh"
# launchd ignores a LaunchAgent plist that is group or world writable.
chmod 644 "$agents/com.fwcoach.collector.plist"

set -- --root "$work/root" \
  --identifier com.fwcoach.collector \
  --version "$version" \
  --install-location / \
  --ownership recommended \
  --scripts "$here/scripts"
if [ -n "${PKG_SIGN_IDENTITY:-}" ]; then
  set -- "$@" --sign "$PKG_SIGN_IDENTITY" --timestamp
  if [ -n "${PKG_KEYCHAIN:-}" ]; then
    set -- "$@" --keychain "$PKG_KEYCHAIN"
  fi
fi
pkgbuild "$@" "$out"
