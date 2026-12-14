---
'@fwcoach/api': minor
---

Rollup rows carry cost: `cost_usd`, `cost_coverage`, `cost_price_ids` and `cost_unpriced_reason` on `request_rollup_daily`, filled by `job rollup`. Loading a new price queues the days it covers, and the next rollup run reprices them without writing raw events.
