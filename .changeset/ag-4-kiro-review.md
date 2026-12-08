---
'@fwcoach/collector': patch
'@fwcoach/contracts': minor
---

Kiro adapter review fixes: shared drift counter with capped names, drift counted once per line, unknown turn statuses sent as `unknown`, `loop_count` optional and left out when not recorded, replaced files detected by their first line, skipped sessions logged by error code.
