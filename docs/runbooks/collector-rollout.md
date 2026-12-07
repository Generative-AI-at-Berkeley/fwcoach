# Collector rollout

How the collector gets onto engineers' Macs through Jamf, and how to upgrade,
roll back and remove it. Packaging decision: [ADR 0014](../decisions/0014-collector-packaging.md).

Status: **draft.** The package build in `.github/workflows/release.yml`, the
postinstall reload, and the daemon's heartbeat and registration log lines are
not built yet. This describes what AG-1 will ship, and changes with it.

## Installed files

| Path                                                       | What                                      |
| ---------------------------------------------------------- | ----------------------------------------- |
| `/Library/Application Support/fwcoach/node`                | Pinned Node 24 LTS binary                 |
| `/Library/Application Support/fwcoach/app/`                | Built collector and its production deps   |
| `/Library/LaunchAgents/com.fwcoach.collector.plist`        | Starts `fwcoach run` for each user        |
| `~/Library/Application Support/fwcoach/state/` (mode 0700) | Buffer, cursors, `device.json` (per user) |
| `~/Library/Logs/fwcoach/collector.log`                     | stderr from launchd (per user)            |

The collector writes nothing outside its state folder and log file.

## Install

1. Upload the signed, notarized `.pkg` from the GitHub release to Jamf.
2. Deliver the registration credential file and the `FWCOACH_*` settings in
   the plist's `EnvironmentVariables` through the Jamf policy. The ingest URL
   is required.
3. Scope the policy to a pilot group first.
4. Check a pilot machine: `launchctl print gui/$(id -u)/com.fwcoach.collector`
   shows it running, and the log has `device registered`.
5. In the dashboard, fleet health shows the new devices and their agent
   version within one flush interval (5 minutes).

## Check what a collector sends

On the machine, as the engineer:

```sh
"/Library/Application Support/fwcoach/node" "/Library/Application Support/fwcoach/app/dist/main.js" run --dry-run
```

This prints the exact OTLP request one collection pass would send, and sends
nothing.

## Upgrade

Push the new `.pkg` with the same Jamf policy. The postinstall script reloads
the LaunchAgent for logged-in users. Buffered events and cursors in the state
folder carry over to the new version.

## Roll back

Push the previous `.pkg`. The buffer format is a SQLite file the older version
can open as long as the table layout has not changed. A release that changes
it says so in its changelog and is not safe to roll back past.

## Uninstall

1. `launchctl bootout gui/$(id -u)/com.fwcoach.collector` for each logged-in
   user, then remove `/Library/LaunchAgents/com.fwcoach.collector.plist` and
   `/Library/Application Support/fwcoach/`.
2. Remove each user's `~/Library/Application Support/fwcoach/` and
   `~/Library/Logs/fwcoach/`. Events still in the buffer are lost.

## Troubleshooting

- **No `device registered` in the log:** the registration credential path or
  file is wrong, or the ingest URL is unreachable. See
  [device-credential.md](device-credential.md).
- **`buffer unreadable, moved aside`:** the buffer was corrupt. The collector
  started a new one and keeps running. Its old contents are lost.
- **Heartbeat shows `unauthorized`:** the device credential was refused after
  one refresh. Uploads stop until the collector restarts and registers again.
