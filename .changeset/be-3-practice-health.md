---
'@fwcoach/api': minor
---

`GET /v1/practice/health` serves `api.PracticeHealth` from the new `practice_rule` and `antipattern_finding` tables, counting engineers per rule and never naming them. It answers 503 while the rule catalog is empty. The org overview now covers the unit's whole subtree of the department tree.
