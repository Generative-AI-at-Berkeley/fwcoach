#!/bin/sh
# launchd starts this for each logged-in user (com.fwcoach.collector.plist).
# launchd expands neither ~ nor $HOME in a plist, so StandardErrorPath cannot
# name a per-user log. The log and state paths from ADR 0014 are built here
# instead, where launchd has set HOME to the user's home folder.
set -eu

: "${HOME:?HOME is not set. Run this as the engineer, through launchd.}"

# Node and the app sit next to this script, so an expanded package runs too.
here=$(cd "$(dirname "$0")" && pwd)

log_dir="$HOME/Library/Logs/fwcoach"
mkdir -p "$log_dir"
log="$log_dir/collector.log"

# Nothing else trims the log, so it is rotated each time launchd starts the
# daemon, keeping one old file. The arithmetic drops the padding wc adds.
if [ -f "$log" ] && [ $(($(wc -c <"$log"))) -gt 10485760 ]; then
  mv -f "$log" "$log.1"
fi

if [ -z "${FWCOACH_STATE_DIR:-}" ]; then
  FWCOACH_STATE_DIR="$HOME/Library/Application Support/fwcoach/state"
  export FWCOACH_STATE_DIR
fi
# The state folder holds the device credential.
mkdir -p "$FWCOACH_STATE_DIR"
chmod 700 "$FWCOACH_STATE_DIR"

# The catalog of names the policy may send at L1 ships in the package
# (build-pkg.sh). Jamf can still point FWCOACH_CATALOG_PATH elsewhere.
if [ -z "${FWCOACH_CATALOG_PATH:-}" ] && [ -f "$here/catalog.json" ]; then
  FWCOACH_CATALOG_PATH="$here/catalog.json"
  export FWCOACH_CATALOG_PATH
fi

# exec, so launchd's SIGTERM reaches node and the daemon stops cleanly.
# The flags keep the collector inside its memory and wakeup budget; the soak
# (test/soak/main.ts) runs with the same ones and says what each is worth.
# They are arguments because NODE_OPTIONS refuses some of them. --jitless
# also removes WebAssembly, which fetch needs, so the collector uses node:http.
exec "$here/node" --jitless --optimize-for-size --no-memory-reducer --expose-gc \
  "$here/app/dist/main.js" run >>"$log" 2>&1
