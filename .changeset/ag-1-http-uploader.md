---
'@fwcoach/collector': minor
---

`HttpUploader` sends OTLP batches to ingest and maps every response to an `UploadOutcome`, reading `Retry-After` in both its forms and refreshing the credential once after a 401. Any 2xx is accepted, other 4xx are permanent `rejected_request` failures, and 408, 5xx, network errors, timeouts and credential failures are `retryable`. The request goes to `{ingestUrl}/v1/logs`, keeping any path prefix on `ingestUrl`.
