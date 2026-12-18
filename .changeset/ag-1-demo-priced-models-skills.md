---
'@fwcoach/testkit': patch
---

`generateDay` records token usage under model IDs from the price book (`claude-opus-4-8`, `claude-sonnet-4-6`, `claude-haiku-4-5`) instead of the fixture's `default`, lists four synthetic plugin skills in each inventory snapshot, and invokes three of them. `pnpm demo` loads `db/seeds/price_book.json` with the prices job before the rollup, so the demo shows priced cost and skill adoption, including one installed skill nobody uses.
