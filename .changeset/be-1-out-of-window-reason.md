---
'@fwcoach/contracts': minor
---

`RejectionReason` adds `out_of_window`: an event whose `occurred_at` is more than 13 months back or more than a day ahead. Separate from `invalid_schema` so fleet health can tell a device with a bad clock from a broken collector.
