---
'@fwcoach/collector': minor
---

`HttpUploader` sends OTLP batches to ingest and maps every response to an `UploadOutcome`, reading `Retry-After` in both its forms and refreshing the credential once after a 401.
