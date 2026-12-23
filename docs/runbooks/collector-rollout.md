# Collector rollout

How the collector gets onto engineers' Macs through Jamf, and how to upgrade,
roll back and remove it. Packaging decision: [ADR 0014](../decisions/0014-collector-packaging.md).

Status: **draft.** The package build, the LaunchAgent and the postinstall
reload are built (`packages/collector/packaging/`, the `collector-pkg` job in
`.github/workflows/release.yml`), and so are the daemon's disk buffer, Jamf
registration and its heartbeat. Signing and notarization have not run yet,
because the release secrets are not set. Steps that depend on work outside
the collector are marked "not built".

## Installed files

| Path                                                       | What                                                                       |
| ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| `/Library/Application Support/fwcoach/node`                | Pinned Node 24 LTS binary                                                  |
| `/Library/Application Support/fwcoach/app/`                | Built collector and its production deps                                    |
| `/Library/Application Support/fwcoach/launch-agent.sh`     | Sets per-user log and state paths, runs the agent                          |
| `/Library/LaunchAgents/com.fwcoach.collector.plist`        | Starts `fwcoach run` for each user                                         |
| `~/Library/Application Support/fwcoach/state/` (mode 0700) | `buffer.sqlite`, `cursors.json`, `device.json` and `sent.jsonl` (per user) |
| `~/Library/Logs/fwcoach/collector.log`                     | stdout and stderr of the collector (per user)                              |

The collector writes nothing outside its state folder and log file.

launchd does not expand `~` or `$HOME` in a plist, so the plist has no
`StandardErrorPath`. It runs `launch-agent.sh`, which creates the log folder
and the state folder under the user's `HOME`, sets `FWCOACH_STATE_DIR` unless
Jamf set it, and `exec`s Node with output appended to `collector.log`. If the
log is over 10 MB when it starts, it first moves it to `collector.log.1`,
replacing the one there.

It runs Node with `--jitless --optimize-for-size --no-memory-reducer
--expose-gc`, which keep the collector under 80 MB RSS between passes and
stop it waking up between passes. A pass that reads thousands of new events
still peaks above 80 MB for under a second, and the soak fails if that peak
reaches 160 MB. The resource soak
(`pnpm --filter @fwcoach/collector soak`) runs with the same flags, and `packages/collector/test/soak/main.ts` says what each one saves.
They are passed as arguments because `NODE_OPTIONS` refuses some of them, so
do not move them into the plist. `--jitless` also removes WebAssembly, which
`fetch` needs for its HTTP parser. That is why the collector must not use
`fetch`: it sends with `node:http` (`src/upload/post.ts`).

## Build a package locally

On a Mac, from the repo root, after `pnpm install`:

```sh
packages/collector/packaging/build-pkg.sh 0.1.0 /tmp/fwcoach-collector.pkg
pkgutil --payload-files /tmp/fwcoach-collector.pkg
```

The script downloads the pinned Node release (version and SHA-256 at the top
of the script) and checks its hash, builds the collector, copies it with
`pnpm deploy --prod`, and runs `pkgbuild`. Set `PKG_ARCH=x64` for an Intel
build, or `PKG_NODE=/path/to/node` to ship a Node 24 binary you already have.
Without `PKG_SIGN_IDENTITY` the package is unsigned. Do not give an unsigned
package to Jamf.

To try the payload without installing it, expand it and run the launcher
against a scratch home folder:

```sh
pkgutil --expand-full /tmp/fwcoach-collector.pkg /tmp/fwcoach-expanded
env -i HOME=/tmp/fwcoach-home PATH=/usr/bin:/bin \
  "/tmp/fwcoach-expanded/Payload/Library/Application Support/fwcoach/launch-agent.sh"
```

With no ingest URL it exits at once and `collector.log` under
`/tmp/fwcoach-home` says `Invalid collector config`.

## Release

Pushing a `v*` tag runs the `collector-pkg` job. It builds the package on a
macOS runner, signs it with the Developer ID Installer certificate,
notarizes and staples it, attests its provenance, and attaches
`fwcoach-collector-<version>-darwin-arm64.pkg` to the GitHub release. The
version is the collector's own `package.json` version, which is also the
agent version the collector reports.

The job runs in the `release-macos` environment. Restrict that environment to
`v*` tags. It needs:

| Name                              | Kind     | What                                                        |
| --------------------------------- | -------- | ----------------------------------------------------------- |
| `MACOS_INSTALLER_CERT_P12_BASE64` | secret   | Developer ID Installer certificate and key, `.p12`, base64  |
| `MACOS_INSTALLER_CERT_PASSWORD`   | secret   | Password of that `.p12`                                     |
| `MACOS_INSTALLER_IDENTITY`        | variable | Full identity name, `Developer ID Installer: <Team> (<ID>)` |
| `APPLE_NOTARY_KEY_P8`             | secret   | App Store Connect API key (`.p8` contents) for notarytool   |
| `APPLE_NOTARY_KEY_ID`             | secret   | That key's ID                                               |
| `APPLE_NOTARY_ISSUER_ID`          | secret   | The App Store Connect issuer ID                             |

The package is arm64 only. Intel Macs need a second build with
`PKG_ARCH=x64`, and that is still an open question.

Check a downloaded package before uploading it to Jamf:

```sh
pkgutil --check-signature fwcoach-collector-<version>-darwin-arm64.pkg
spctl --assess --type install -v fwcoach-collector-<version>-darwin-arm64.pkg
gh attestation verify fwcoach-collector-<version>-darwin-arm64.pkg --repo <org>/fwcoach
```

## Install

1. Upload the signed, notarized `.pkg` from the GitHub release to Jamf.
2. In the same Jamf policy, after the package, run a script that writes the
   `FWCOACH_*` settings into the plist's `EnvironmentVariables` and reloads
   the agent for logged-in users. The package ships the plist with
   `FWCOACH_INGEST_URL` and `FWCOACH_REGISTRATION_CREDENTIAL_PATH` empty, and
   every install replaces the plist, so this step runs on every install and
   upgrade. For each key:

   ```sh
   plutil -replace EnvironmentVariables.FWCOACH_INGEST_URL -string "<ingest URL>" \
     /Library/LaunchAgents/com.fwcoach.collector.plist
   ```

   Then for each logged-in user, `launchctl bootout gui/<uid>/com.fwcoach.collector`
   and `launchctl bootstrap gui/<uid> /Library/LaunchAgents/com.fwcoach.collector.plist`.
   launchd reads the plist only when the agent is loaded. Optional keys are
   listed in a comment in the plist. Leave a key out rather than setting it
   to an empty string, which fails validation.

   One optional key changes what leaves the machine. `FWCOACH_UPLOAD_IDES`
   lists the `source.ide` values the collector uploads, comma separated. The
   default, `claude-code,cursor,fwcoach`, keeps Kiro events in the buffer
   until Freshworks accepts `kiro` ([proposed fields](../contracts/proposed-fields.md)).
   Once it does, set `claude-code,cursor,kiro,fwcoach` and reload, and the
   held events go out on the next flush. Held events count toward
   `FWCOACH_BUFFER_MAX_BYTES`, so past it the oldest are evicted and counted
   in the heartbeat like any others. A first install reads the existing
   history only as fast as uploads free the buffer, so on a laptop with
   months of sessions it arrives over a few hours instead of being evicted.

   The catalog also changes what leaves the machine. At L1 a skill, command,
   subagent, tool or MCP server name goes out only if it is in the catalog
   (ADR 0015). Build the package with `PKG_CATALOG=<catalog.json>` and it
   ships as `catalog.json` next to the app, and `launch-agent.sh` points
   `FWCOACH_CATALOG_PATH` at it. The file is JSON:
   `{"names": ["<plugin>:<skill>"], "tools": [], "mcpServers": ["github"]}`.
   Without one, every such name goes out as `custom` or `mcp:custom`. A
   catalog that does not parse stops the collector with `Invalid catalog` in
   the log.

3. Deliver the registration credential file to the path in
   `FWCOACH_REGISTRATION_CREDENTIAL_PATH`. It must be readable by the
   engineer's account. The collector reads it to register and never changes
   or deletes it.
4. Scope the policy to a pilot group first.
5. Check a pilot machine: `launchctl print gui/$(id -u)/com.fwcoach.collector`
   shows it running, and `collector.log` has the line `device registered`.
6. Not built: in the dashboard, fleet health shows the new devices and their
   agent version within one flush interval (5 minutes).

Until step 2 has run, the agent starts, finds no ingest URL, logs
`Invalid collector config` and exits. launchd retries once a minute
(`ThrottleInterval`).

## Check what a collector sends

On the machine, as the engineer:

```sh
"/Library/Application Support/fwcoach/node" "/Library/Application Support/fwcoach/app/dist/main.js" run --dry-run
```

This prints what `run --once` would send now, one delivery message per line:
what is still buffered, then what the adapters find past their saved cursors.
Events that `FWCOACH_UPLOAD_IDES` holds are left out. It sends nothing and
writes nothing. The heartbeat a running daemon adds is not predicted.
`show --last 24h` in place of `run --dry-run` prints what ingest accepted in
the last 24 hours, from `sent.jsonl`, up to 7 days back. Both need the same
`FWCOACH_*` variables in the shell, so copy them from the plist, and
`export FWCOACH_STATE_DIR="$HOME/Library/Application Support/fwcoach/state"`,
which the launcher normally sets.

## Upgrade

Push the new `.pkg` with the same Jamf policy. The postinstall script boots
out and bootstraps the LaunchAgent for every user with a GUI session, then
the Jamf script from Install step 2 writes the settings back and reloads it
again. Buffered events and cursors in the state folder carry over to the new
version. Files that an older version installed and the new one does not are
left in `app/` and are never loaded.

## Roll back

Push the previous `.pkg`. The buffer format is a SQLite file the older version
can open as long as the table layout has not changed. A release that changes
it says so in its changelog and is not safe to roll back past.

## Uninstall

1. `launchctl bootout gui/$(id -u)/com.fwcoach.collector` for each logged-in
   user, then remove `/Library/LaunchAgents/com.fwcoach.collector.plist` and
   `/Library/Application Support/fwcoach/`. Run
   `pkgutil --forget com.fwcoach.collector` so Jamf and the installer stop
   reporting it as installed.
2. Remove each user's `~/Library/Application Support/fwcoach/` and
   `~/Library/Logs/fwcoach/`. Events still in the buffer are lost.

## Troubleshooting

- **`Invalid collector config` in the log:** a required `FWCOACH_*` value is
  missing or malformed. Check the plist's `EnvironmentVariables`, then reload
  the agent.
- **No `device registered` in the log:** the registration
  credential path or file is wrong, or the ingest URL is unreachable. See
  [device-credential.md](device-credential.md).
- **`buffer unreadable, moved aside`:** the buffer was corrupt.
  The collector started a new one and keeps running. Its old contents are
  lost.
- **Heartbeat shows `unauthorized`:** ingest refused the device credential,
  and rotating it or registering again did not help. The collector keeps the
  events and retries with backoff, so it recovers on its own once ingest
  accepts the credential or a new registration credential is delivered.
- **Heartbeat shows `rate_limited`:** ingest answered 429. The collector
  keeps the batch, waits out any `Retry-After`, and lowers the batches it
  sends per flush to what ingest let through, but never below one. So the
  drain after an offline period assumes ingest allows at least one batch
  (500 events) per flush interval, and below that every flush draws a 429.
  BE-1 has not set rate limits yet.
