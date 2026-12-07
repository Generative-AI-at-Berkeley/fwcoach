# @fwcoach/collector

The `fwcoach` agent. It reads harness data on the engineer's machine, applies
the content policy, buffers in `FWCOACH_STATE_DIR` and uploads to ingest. Run
`fwcoach --help` for every command.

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
