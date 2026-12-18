---
'@fwcoach/api': minor
---

The daily rollup evaluates the four approved practice rules (empty sessions, very long sessions, repeated tool failures, subagent runs with no parent) and writes `antipattern_finding` in the same transaction, so a rerun gives the same rows. Each evaluated day is recorded in `app.practice_evaluated_day`. Practice health counts only evaluated days, and returns `dataThrough: null` with no rules when none is in the range, instead of zeros. The migration queues every already rolled-up day, so the next rollup evaluates them.
