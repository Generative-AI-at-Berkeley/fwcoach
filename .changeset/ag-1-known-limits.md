---
'@fwcoach/collector': patch
---

Heartbeat IDs carry a sequence number kept in stateDir, so a heartbeat after a restart in the same flush interval is no longer dropped as a duplicate, and `last_success_at` survives a restart. A single event whose upload is cut off by a connection reset is retried up to three times in a row before it becomes `event_rejected`; a 413 still rejects it at once. The chaos test runs the collector with the same Node flags as the launch agent.
