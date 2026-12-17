---
'@fwcoach/api': minor
'@fwcoach/contracts': minor
---

Org overview and leader rollup costs come from the priced rollup rows, with request-weighted coverage, instead of always `null`. `?explain=true` adds the price rows behind each cost. `api.Cost` gains the optional `explain` list of `api.CostLine`; `api.PriceKind`, `api.PriceUnit` and `api.TokenClass` move into the contract.
