---
'@fwcoach/collector': minor
---

The content policy is now a per-event-type allowlist (ADR 0015). Fields no table lists are removed, the repo name is never sent, `msg` is the event type, and at L1 skill, command and subagent names outside the catalog go out as `custom`. `applyPolicy` takes an optional set of catalog names.
