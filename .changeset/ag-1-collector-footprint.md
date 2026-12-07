---
'@fwcoach/collector': patch
---

The collector stays inside its resource budget. Uploads and credential calls use `node:http` instead of `fetch`, request timers are cancelled when a request ends, a pass normalizes and buffers 500 events at a time, and the end of each pass runs a garbage collection when Node allows it. The launch script runs Node with `--jitless --optimize-for-size --no-memory-reducer --expose-gc`. New `soak` script measures CPU, memory and wakeups.
