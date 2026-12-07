---
'@fwcoach/contracts': minor
---

`daemon_heartbeat` and `event_rejected` have real data schemas and fixtures. Like other event data, unknown keys are stripped, not rejected. Heartbeat counters are deltas since the previous heartbeat. `credential.state` says whether the collector holds a credential. With `present`, a null `expires_at` means the credential never expires. Events the collector emits about itself go out with `source.ide` set to `COLLECTOR_IDE` (`fwcoach`), a proposed value.
