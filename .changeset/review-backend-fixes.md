---
'@fwcoach/contracts': minor
'@fwcoach/api': patch
'@fwcoach/dashboard': patch
---

`api.PracticeTotals` `activeEngineers`, `engineersWithFindings` and `engineersWithCritical` are null when no day in the range was evaluated, instead of 0. The practice rules count a failed tool call as a tool call, so `empty-session` no longer flags a session whose only call failed, and a call the user interrupted is not a failure for `tool-failures`. `app.department_skill_share` returns nothing to a caller who cannot see 1 to 4 people in the department. The OpenAPI document marks every implemented route as done and no longer lists `explain` on `/v1/me/data`, which ignores it. The practice page's empty state for a missing rule catalog says how to install it.
