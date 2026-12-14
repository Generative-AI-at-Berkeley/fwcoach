---
'@fwcoach/collector': minor
---

`DiskBuffer` keeps buffered events in a `node:sqlite` file in `stateDir`, fsync'd on every append, so they survive a crash (ADR 0013).
