---
'@fwcoach/collector': minor
---

`fwcoach show --last <duration>` prints the messages ingest accepted in that window, from `stateDir/sent.jsonl` (mode 0600, 7 days, 10 MB). `fwcoach run --dry-run` now prints one delivery message per line, the same form, instead of one OTLP request, and starts from the saved cursors and the pending buffer, so it prints what `run --once` would send. It still sends and writes nothing.
