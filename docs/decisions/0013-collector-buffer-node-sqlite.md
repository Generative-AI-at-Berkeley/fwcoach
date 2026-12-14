# 0013: Collector buffer is a node:sqlite file in stateDir

- Status: proposed
- Date: 2026-12-06
- Deciders: AG-1 owner

## Context

The collector must never lose an event it has buffered, even when the
process is killed mid-write. AG-1 (#10) leaves the storage choice open:
append-only segment files or `node:sqlite`. The buffer also has to
de-duplicate on `event_id`, return the oldest events first, delete acked
events by ID, and evict the oldest once it passes `bufferMaxBytes`.

Segment files need our own framing, checksums, torn-record recovery,
compaction after acks and an index for de-duplication. Each of those is a
place for a crash-safety bug. `node:sqlite` ships with Node, so it adds no
dependency, and SQLite already handles atomic commits and torn writes. AG-3
reads Cursor's databases with `node:sqlite` too.

## Decision

- `DiskBuffer` keeps events in one SQLite file, `stateDir/buffer.sqlite`.
  `stateDir` is created with mode 0700.
- `journal_mode = WAL` and `synchronous = FULL`, so every commit is fsync'd
  before `append` resolves.
- Each `append` is one transaction: insert (ignoring a known `event_id`),
  then evict the oldest rows until the total is under `bufferMaxBytes`.
- Byte counts are the event's JSON length, the same measure `MemoryBuffer`
  uses, so both pass the same `bufferContract` tests.
- A file SQLite reports as corrupt or not a database, or one that fails
  `PRAGMA quick_check`, is renamed to `buffer.sqlite.corrupt-<ms>` with its
  WAL files, and the buffer starts empty. The daemon logs a warning and keeps
  running. Any other open error (permissions, full disk) is thrown, so a
  healthy buffer is never discarded.
- A buffered event that no longer parses or validates (written by another
  collector version) is dropped with a warning when `peek` reaches it, so it
  cannot fail every flush. It is counted in `evicted`, so the heartbeat
  shows the loss.
- `busy_timeout = 5000`, so a second connection holding the write lock
  delays an append instead of failing it.

## Consequences

- The Node floor moves from 22.12 to 22.13, the first 22.x where
  `node:sqlite` needs no flag. Node 22 prints an `ExperimentalWarning` once
  at startup. Node 24 does not.
- The packaging decision (bundled Node or single-file build) has to keep
  `node:sqlite`, which is built into Node and so ships with either.
- A corrupt buffer loses what it held. Those events are not re-read, because
  their adapter cursors were already saved.
- The kill -9 test proves a resolved append survives the process dying. It
  cannot simulate power loss. That rests on SQLite's guarantees for
  `synchronous = FULL`.
