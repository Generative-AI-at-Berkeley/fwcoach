---
'@fwcoach/contracts': minor
---

`RejectionReason` adds `not_json`: base64 that does not decode to JSON. BE-1 records it in `app.ingest_rejection`, separate from `invalid_schema`, so fleet health can tell a collector encoding bug from format drift.
