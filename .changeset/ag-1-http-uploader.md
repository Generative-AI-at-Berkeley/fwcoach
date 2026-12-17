---
'@fwcoach/collector': minor
---

`HttpUploader` sends OTLP batches to ingest and maps every response to an `UploadOutcome`, reading `Retry-After` in both its forms and refreshing the credential once after a 401. Any 2xx is accepted and only a 400 is a permanent `rejected_request`. A 413, or a connection reset while sending a body over 64 KiB, is `too_large`. Every other 4xx, 5xx, network error, timeout and credential failure is `retryable`, with the response's `Retry-After` as `retryAfterMs`. Requests go through `node:http`, not `fetch`. The request goes to `{ingestUrl}/v1/logs`, keeping any path prefix on `ingestUrl`.
