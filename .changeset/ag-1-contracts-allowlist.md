---
'@fwcoach/contracts': minor
---

`FIELD_ALLOWLIST` lists, per event type, the fields the collector may send at L0 and L1 as `{ L0, L1 }` path lists, with `ENVELOPE_FIELDS` and `DATA_FIELDS` as its two parts (ADR 0015). A new event type needs a table, and a field added to a data schema is not sent until its path is listed. The collection notice is generated from these tables with `pnpm --filter @fwcoach/collector gen:notice`.
