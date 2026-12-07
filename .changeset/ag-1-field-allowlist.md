---
'@fwcoach/collector': minor
---

The content policy is now a per-event-type allowlist (ADR 0015). Fields no table lists are removed, the repo name is never sent, `msg` is the event type, and at L1 skill, command and subagent names outside the catalog go out as `custom`. A value with the wrong shape in an allowed field goes out as a placeholder, and the send result lists its path in `withheld`. `applyPolicy` takes an optional set of catalog names.
