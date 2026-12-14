---
'@fwcoach/collector': minor
---

`flushOnce` drains the buffer and handles every upload outcome: it acks accepted and partial batches, acks and logs refused ones, splits batches that are too large and replaces a lone oversized event with `event_rejected`, and backs off with full jitter (capped at 30 minutes) on rate limits, server errors and refused credentials.

Each adapter's cursor is kept in `stateDir/cursors.json` and passed back as `since`. It moves only after that pass's events are in the buffer.

`runDaemon` appends a `daemon_heartbeat` every pass with buffer levels, evictions and drops since the previous heartbeat, the upload state, and whether the device holds a credential and when it expires. Collector events go out with `source.ide: fwcoach`. `DaemonDeps.deviceId` is replaced by `device`, which is asked for the device ID at use time.

`fwcoach run` keeps its buffer in `stateDir` with `DiskBuffer` and registers with `JamfCredentialProvider` when `FWCOACH_REGISTRATION_CREDENTIAL_PATH` is set. `--dry-run` still buffers in memory, moves no cursor and does not register.
