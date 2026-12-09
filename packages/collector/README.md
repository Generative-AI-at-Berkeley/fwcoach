# @fwcoach/collector

The `fwcoach` agent. It reads harness data on the engineer's machine, applies
the content policy, buffers in `FWCOACH_STATE_DIR` and uploads to ingest. Run
`fwcoach --help` for every command.

Every flush interval (5 minutes) it runs one pass. Each adapter's new
observations go through normalize and the field allowlist
([ADR 0015](../../docs/decisions/0015-collector-field-allowlist.md)) into the
`node:sqlite` buffer
([ADR 0013](../../docs/decisions/0013-collector-buffer-node-sqlite.md)), and
only then is the adapter's cursor saved, under `<harness>:events`. The pass
then appends a `daemon_heartbeat` and uploads from the buffer. Settings are
listed in `packaging/com.fwcoach.collector.plist`. Install, upgrade and logs
are in the [rollout runbook](../../docs/runbooks/collector-rollout.md).

## Tests that run the real daemon

```sh
pnpm --filter @fwcoach/collector test:chaos --kills 200 --seed 7  # SIGKILL during collect and flush
pnpm --filter @fwcoach/collector soak --minutes 60                # CPU, RSS and wakeups, macOS only
```

The chaos run prints lost and duplicate counts at its stub ingest and exits 1
on either. A 20-kill version runs with the unit tests, the 200-kill one nightly
(`.github/workflows/chaos-nightly.yml`). `src/state-dir.test.ts` runs the
collector with HOME, TMPDIR and its working directory in one watched folder
and fails on any write there outside `FWCOACH_STATE_DIR`.

## Check what a collector sends

Two commands print the same thing: one delivery message per line, the JSON
inside each OTLP log record's `body.bytesValue`
([docs/contracts](../../docs/contracts)). That is what ingest decodes and
stores, field for field. The OTLP envelope around it adds only the collector
version and each event's timestamp.

```sh
fwcoach run --dry-run      # what the next pass would send
fwcoach show --last 24h    # what was sent, up to 7 days back (30m, 24h, 7d)
```

From a checkout, with the root `.env` loaded:

```sh
pnpm --filter @fwcoach/collector dry-run
pnpm --filter @fwcoach/collector show --last 24h
```

`fwcoach run --dry-run` prints what `fwcoach run --once` would send now:
events still waiting in the buffer, then events the adapters find past their
saved cursors, after the content policy. It sends nothing and writes nothing,
so the next real run sends everything it printed. Until the device registers,
`device_id` shows as `dev_LOCAL`. A running daemon also sends a
`daemon_heartbeat` each pass, and `event_rejected` for an event too large to
upload. The dry run does not predict those.

`fwcoach show` reads `sent.jsonl` in the state directory. After ingest accepts
a batch, the collector appends each message in it with the time it was sent.
A partly accepted batch is kept whole, because OTLP does not say which
records were refused. Batches that were not accepted are not kept. The file is
mode 0600 and holds only what already left the machine. Entries older than 7
days are dropped, and past 10 MB the oldest go first.

Both print to stdout, so `jq` works on either. An empty result is said on
stderr.

```sh
fwcoach show --last 1h | jq -r '.payload.event_type' | sort | uniq -c
```
