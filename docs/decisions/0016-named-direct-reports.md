# 0016: Leader rollups name direct reports

- Status: proposed
- Date: 2026-12-22
- Deciders: lead (pending), BE-2 and BE-3 owners

## Context

PR #82 shipped the leader rollup without named direct reports. Its note said
naming them waited on a separate privacy decision. Without names, a manager
cannot reach an engineer page from the dashboard, and the coaching views are
only reachable by typing a URL.

PR #214 added `directReports` to `GET /v1/leaders/{managerId}/rollup` and the
"Reporting to" table in the dashboard. That made the decision in code before it
was recorded here. This ADR records it so it can be accepted or reversed.

## Decision

- The leader rollup names the leader's direct reports as of the last day of
  the range, sorted by name.
- A report is listed only if the caller may view them on that day, by the same
  `app.can_view` rule as `GET /v1/engineers/{engineerId}`.
- Each listed report carries enablement signals only: harnesses used and the
  count of installed skills never used, from days the caller may see. No
  volume, no tokens, no cost, and never ordered by a usage metric.
- Naming a person with signals is a view of that person. Each listed report
  writes one `access_log` row in the same transaction.

## Consequences

- Managers can click through to an engineer page, which already applies
  AccessPolicy, row-level security and `access_log`.
- A manager sees which tools each report used and how many installed skills
  they never used. That is less than the engineer page shows, but it is shown
  for every report at once, so `access_log` grows by one row per report per
  rollup view.
- If this is rejected, remove `directReports` from the contract and the route,
  and the dashboard falls back to typed engineer URLs.
