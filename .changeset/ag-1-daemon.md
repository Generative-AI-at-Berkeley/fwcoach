---
'@fwcoach/collector': minor
---

`flushOnce` drains the buffer and handles every upload outcome: it acks accepted and partial batches, drops and counts refused ones, splits batches that are too large and replaces a lone oversized event with `event_rejected`, and backs off with full jitter (capped at 30 minutes) on rate limits, server errors and refused credentials.

Each adapter's cursor is kept in `stateDir/cursors.json` and passed back as `since`. It moves only after that pass's events are in the buffer.
