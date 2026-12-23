# Ingest contract

How events get from the collector to the backend. The schema in code is
`packages/contracts`. This doc covers what code cannot: the flow, the limits,
and what is still unknown.

Source: the v2 payload format Freshworks asked us to build against (still in
development on their side) and their answers in the project thread. When
either changes, update this doc and the contracts package in the same PR.

## Wire format

```
POST {ingestUrl}/v1/logs
Authorization: Bearer <device credential>
Content-Type: application/json

OTLP JSON logs request
  resourceLogs[].scopeLogs[].logRecords[]
    body.bytesValue = base64( DeliveryMessage )

DeliveryMessage
  account_id       "ai-telemetry-internal"
  service          "ai-builder-telemetry"
  payload_type     "ai_builder_event"
  payload_version  2
  msg_id           = payload.event_id   (de-duplication key)
  payload          one v2 event
```

Every v2 event has the same outer blocks (`source`, `device`, `session`,
`model`, `repo`, `pdlc`, `data`, `ext`). Only `event_type` and `data` change
between types. A missing key means not measured. `0` means measured as zero.
No prompts, file paths or file contents are ever sent.

## Device identity

The collector reuses the Freshworks flow and never signs anyone in:

```mermaid
sequenceDiagram
  participant J as Jamf
  participant C as collector
  participant P as pipeline
  J->>C: install package + one-time registration credential
  C->>P: register (registration credential)
  P->>P: validate device against Jamf
  P-->>C: device ID + rotating device credential
  loop every 5 minutes
    C->>P: POST /v1/logs (Bearer current credential)
    P-->>C: 200 / partialSuccess / 429 / 401
  end
  C->>P: rotate before expiry
  P-->>C: next credential
```

The mock's `/v1/devices/register` and `/v1/devices/credential` paths are our
invention. The real pipeline's paths are configuration. The shapes are in
`@fwcoach/contracts` (`DeviceRegistration`, `DeviceCredentialRotation`),
agreed with AG-1 on #59.

| Call     | Request                                                                    | 200                         | Otherwise                                                      |
| -------- | -------------------------------------------------------------------------- | --------------------------- | -------------------------------------------------------------- |
| Register | `POST /v1/devices/register`, `Bearer <registration credential>`, body `{}` | `{ device_id, credential }` | 401 no token. 429 or 503 with `Retry-After`                    |
| Rotate   | `POST /v1/devices/credential`, `Bearer <current credential>`, body `{}`    | `{ credential }`            | 401 unknown, expired or revoked. 429 or 503 with `Retry-After` |

- The credential is a JWT. Read its lifetime from `exp`. The mock's is a day
  (`INGEST_CREDENTIAL_TTL_SECONDS`), but the real one is open question 1.
- Registering again with the same registration credential returns the same
  `device_id`, revokes that device's earlier credentials and issues a new one.
  The mock accepts any registration credential; the real pipeline checks it
  against Jamf.
- After a rotation, the credential presented keeps working for 15 minutes
  (`INGEST_CREDENTIAL_OVERLAP_SECONDS`) or until it would have expired,
  whichever is sooner, so an upload already in flight still lands.
- The collector rotates once 10% of the lifetime is left. After a 401 on
  rotate it registers again, and after a refused registration it waits a day.
- The mock stores the SHA-256 of each credential, never the token, and
  authenticates by looking that hash up. It never trusts the signature.

## Behaviour both sides implement

The mock's limits are configuration, because the real pipeline's are not
known yet: `INGEST_RATE_PER_MINUTE` (6), `INGEST_RATE_BURST` (20) and
`INGEST_MAX_RECORD_BYTES` (65536). The rate limit is a token bucket per
device, checked before the body is read, so a 429 never follows a partial
write. The defaults allow a flush every 5 minutes with room for retries and a
backlog after time offline. Ask Freshworks for the real numbers before
production.

| Situation                                            | Receiver                                                                                                             | Collector                                                                                              |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Same `msg_id` twice                                  | Store once, answer 200                                                                                               | Retries reuse IDs, so this is the normal case                                                          |
| Some records invalid                                 | 200 with `partialSuccess`, keep the rest                                                                             | Ack all, log rejected IDs, never resend them as-is                                                     |
| Event over the size limit                            | Reject the record, reason `too_large` (`bytesValue` over 64 KiB by default)                                          | Replace it with `event_rejected` before sending                                                        |
| Too many requests                                    | 429 with `Retry-After` in seconds, nothing stored (per device: burst 20, then 6 a minute, by default)                | Keep the batch, wait at least that long, jitter                                                        |
| Event store down, or a lock or statement timeout     | 503 with `Retry-After`, nothing stored                                                                               | Keep the batch, wait at least that long, jitter                                                        |
| `occurred_at` out of range                           | Record rejected, reason `out_of_window` (13 months back to 1 day ahead)                                              | Drop it. Check the device clock                                                                        |
| 408, 5xx, network error, or 4xx not listed elsewhere | n/a                                                                                                                  | Keep the batch, exponential backoff with jitter                                                        |
| 400 or 422                                           | 400 when the body is not OTLP JSON. Nothing stored: no batch or rejection row, only the log line and request metrics | Ack the batch and log it                                                                               |
| Unknown or expired credential                        | 401, nothing stored. A rotated-away credential still works during the overlap                                        | Rotate the credential, else register again (at most once a day); keep the batch and retry with backoff |
| Buffer full on the device                            | n/a                                                                                                                  | Evict oldest, count evictions in daemon_heartbeat                                                      |

## Open questions for Freshworks

1. **Credential lifetime.** Described as rotating daily, but the
   `daemon_heartbeat` example implies a longer lifetime. The collector
   reads expiry from the credential and assumes neither.
2. **OTLP envelope.** The doc fixes `body.bytesValue`. We set
   `service.name` and `service.version` resource attributes and one scope.
   Confirm the pipeline ignores or accepts them.
3. **Limits.** Maximum request size, maximum records per request, rate and
   burst limits, and the `Retry-After` format. The mock uses placeholders.
4. **New harness values.** Whether `source.ide` will accept `kiro` and
   `cursor-agent` (see proposed-fields.md).
5. **Claude Code token usage.** The doc lists `token_usage` as Cursor only.
   We plan to read Claude Code usage from local transcripts. Confirm that
   sending it as `token_usage` is acceptable.
6. **New event types.** AG-2 sends six event types the v2 document does not
   list (`api_error`, `context_compacted`, `stop_hooks_ran`, `model_fallback`,
   `turn_completed`, `scheduled_task_fired`; see proposed-fields.md). We
   assume an unknown `event_type` is rejected per record in `partialSuccess`,
   not for the whole request. Confirm.
