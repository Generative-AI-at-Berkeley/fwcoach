---
'@fwcoach/contracts': minor
'@fwcoach/api': patch
'@fwcoach/dashboard': minor
---

Adds `api.ProblemType` and `api.typedProblem()`, so a client can tell one problem from another without reading `detail`. `/v1/practice/health` sends `ProblemType.RuleCatalogMissing` with its 503 while no practice rules are installed. The dashboard shows that as "No practice rules yet", and the org overview shows the price lines behind its estimated cost from `?explain=true`.
