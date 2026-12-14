---
'@fwcoach/collector': minor
---

New setting `FWCOACH_UPLOAD_IDES`: the `source.ide` values the collector uploads, comma separated. It defaults to `claude-code,cursor,fwcoach`, so Kiro events wait in the buffer until Freshworks accepts `kiro`, and the collector's own heartbeat keeps reporting. Held events do not block the events behind them, still count toward the buffer size and are evicted oldest first. Listing a value releases its held events on the next flush. `--dry-run` leaves held events out. `EventBuffer.peek` takes an optional `ides` list.
