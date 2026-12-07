---
'@fwcoach/contracts': minor
---

`daemon_heartbeat` and `event_rejected` have real data schemas and fixtures. Like other event data, unknown keys are stripped, not rejected. Heartbeat counters are deltas since the previous heartbeat. `credential.state` says whether the collector holds a credential, With `present`, a null `expires_at` means the credential never expires. `ext.fwcoach.source_ide` carries the proposed `fwcoach` value for events the collector emits about itself.
