---
'@fwcoach/ingest-mock': patch
---

`app.ensure_ingest_log_partitions` locks `ingest_rejection` before `ingest_batch`, the order uploads take them, so creating a month can no longer deadlock with an upload.
