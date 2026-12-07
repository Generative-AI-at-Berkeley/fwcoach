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
invention. The real pipeline's paths are configuration.

### Device flow messages (proposed by AG-1, for BE-1's mock)

| Step     | Request                                                                                   | Success response                                    |
| -------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Register | `POST /v1/devices/register`, `Authorization: Bearer <registration credential>`, body `{}` | `200 { "device_id": "...", "credential": "<JWT>" }` |
| Rotate   | `POST /v1/devices/credential`, `Authorization: Bearer <current credential>`, body `{}`    | `200 { "credential": "<JWT>" }`                     |

- The registration credential is a text file Jamf installs. Its path is
  `FWCOACH_REGISTRATION_CREDENTIAL_PATH`. The collector reads it and never
  modifies or deletes it, because it lives outside `stateDir`.
- The device credential is a JWT. The collector reads its expiry from the
  `exp` claim and does not check the signature. That is the pipeline's job.
- Both paths are joined onto `FWCOACH_INGEST_URL` keeping any path prefix,
  so `https://host/telemetry` posts to `https://host/telemetry/v1/devices/...`.
- The collector keeps `{ device_id, credential, received_at }` in
  `stateDir/device.json`, mode 0600. It removes any leftover temp file,
  writes a new one, renames it over `device.json` and fsyncs the directory.
- It rotates once less than a tenth of the credential's lifetime is left, so
  a daily credential and a 27-day one both work. If rotation fails while the
  credential is still valid, it keeps using it and tries again next time.
- After a 401 it rotates. Whenever a rotation is answered 401 or 403, after
  an upload 401 or on schedule, it registers again and `device_id` changes.
  That includes a credential that expired while the machine was asleep. Any
  other rotation failure is an error and never registers, so a timeout or
  5xx does not mint a new `device_id`.
- Concurrent callers share one register or rotate request.
- Any non-2xx answer is an error. The collector retries on its next flush.

## Behaviour both sides implement

| Situation                  | Receiver                                        | Collector                                          |
| -------------------------- | ----------------------------------------------- | -------------------------------------------------- |
| Same `msg_id` twice        | Store once, answer 200                          | Retries reuse IDs, so this is the normal case      |
| Some records invalid       | 200 with `partialSuccess`, keep the rest        | Ack all, log rejected IDs, never resend them as-is |
| Event over the size limit  | Reject the record                               | Replace it with `event_rejected` before sending    |
| Too many requests          | 429 with `Retry-After`                          | Keep the batch, wait at least that long, jitter    |
| Event store down           | 503 with `Retry-After`, nothing stored          | Keep the batch, wait at least that long, jitter    |
| `occurred_at` out of range | Record rejected (13 months back to 1 day ahead) | Drop it. Check the device clock                    |
| 408, 5xx or network error  | n/a                                             | Keep the batch, exponential backoff with jitter    |
| Other 4xx (403, 404, 415)  | n/a                                             | Ack the batch and log it                           |
| 401                        | n/a                                             | Rotate, else register again; retry with backoff    |
| Buffer full on the device  | n/a                                             | Evict oldest, count evictions in daemon_heartbeat  |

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
6. **Registration credential reuse.** The flow calls it one-time. The
   collector registers again with it after a refused rotation (including
   one with an expired credential, such as after a weekend asleep) or a
   corrupt `device.json`, and each macOS user on a machine registers separately. If
   the credential is single-use, all three lock the device out. Confirm
   whether it can be reused, or how a device recovers without it.
