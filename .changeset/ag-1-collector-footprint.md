---
'@fwcoach/collector': patch
---

The collector averages under 1% CPU, and does not wake between passes. In a one-hour soak RSS reached 92 MB between passes, and a pass that reads thousands of new events peaked at 115 MB for under a second. The soak fails if that peak reaches 160 MB. Uploads and credential calls use `node:http` instead of `fetch`, request timers are cancelled when a request ends, a pass normalizes and buffers 500 events at a time, and the end of each pass runs a garbage collection when Node allows it. The launch script runs Node with `--jitless --optimize-for-size --no-memory-reducer --expose-gc`. New `soak` script measures CPU, wakeups, and RSS both between passes and at its lifetime peak.
