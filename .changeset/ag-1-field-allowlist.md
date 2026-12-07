---
'@fwcoach/collector': minor
---

The content policy is now a per-event-type allowlist built from `FIELD_ALLOWLIST` in contracts (ADR 0015). Fields no table lists are removed, the repo name is never sent, `msg` is the event type, and at L1 skill, command and subagent names outside the catalog go out as `custom`. A value with the wrong shape in an allowed field goes out as a placeholder, and the send result lists its table path in `withheld`. The content-key scan still runs on every event as a second line, except on keys the table lists, so token counts under `data.tokens.input` are sent. `applyPolicy` takes an optional set of catalog names.
