# Query API

`services/api`. Read-only paths for dashboards, from spec 7.5. Ingestion is
not here (ADR 0002). Routes are registered in `src/routes/v1.ts`.

The OpenAPI 3.1 document is [openapi.json](openapi.json). It is generated from
the Zod schemas in `packages/contracts/src/api` by `pnpm gen:openapi`, and CI
fails if the committed copy is stale. Routes still waiting on a ticket are
marked `x-status: draft`.

## Auth

| Mode    | How the caller is identified                                               | Where                                                                                                                                            |
| ------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `oidc`  | Bearer token from the corporate IdP. `sub` maps to `engineer.sso_subject`. | Anywhere real.                                                                                                                                   |
| `local` | `X-Dev-Engineer: <employee id>`, optional `X-Dev-Roles: platform_admin`    | Only when `NODE_ENV` is `development` or `test`, or with `API_ALLOW_HEADER_AUTH=true` (the compose demo, bound to localhost). Refused otherwise. |

An unset `NODE_ENV` counts as `production`. `local` is refused in production
whatever `API_ALLOW_HEADER_AUTH` says, and the API exits at startup with the reason.

In `oidc` mode the API verifies the token's signature against the IdP's
JWKS, and checks issuer, audience and expiry (`src/auth/oidc.ts`). Only
asymmetric algorithms are accepted. Settings, all required, or the API exits
at startup:

| Variable                | Meaning                                                  |
| ----------------------- | -------------------------------------------------------- |
| `API_OIDC_ISSUER`       | Must equal the token's `iss`.                            |
| `API_OIDC_AUDIENCE`     | This API's identifier at the IdP. Must be in `aud`.      |
| `API_OIDC_JWKS_URL`     | Where the IdP publishes its signing keys.                |
| `API_OIDC_ADMIN_GROUP`  | Members of this group are platform admins.               |
| `API_OIDC_GROUPS_CLAIM` | The claim that lists groups. Optional, default `groups`. |

A person whose directory row has no `sso_subject` is matched by the token's
`email` claim against `work_email`, only when the token's `email_verified`
claim is `true`. A valid token for someone who is not in the directory gets 401. A valid token that matches only by an unverified email, or matches
someone the directory marks as departed (`departed_at`), gets 403 with a
`detail` that says what to fix. Dev headers are ignored in this mode.

Roles: `engineer` (everyone), `manager` (has a direct report in
`manager_edge` today, never assigned and never claimable by header or
token), `platform_admin` (the IdP group above, or `X-Dev-Roles` in local
mode). `manager` is a label for the dashboard. Whether a caller may see a
person is decided by `app.can_view` on the date viewed
([data-model.md](data-model.md#access-control-in-the-database)).

Routes live in an encapsulated Fastify plugin under the `/v1` prefix. Its
auth hook runs for every route the router matches there and sets
`request.principal`. Never gate auth on string checks against `request.url`.
Data reads go through `withCaller` in `src/db.ts`.

## Routes

| Route                                       | Who can call it                                                        | Ticket |
| ------------------------------------------- | ---------------------------------------------------------------------- | ------ |
| `GET /v1/me/data`                           | Anyone, for themselves. Includes the raw rows behind their numbers.    | BE-2   |
| `GET /v1/org/{orgUnitId}/overview`          | Managers of that unit, admins. Small populations write `access_log`.   | BE-3   |
| `GET /v1/org/{orgUnitId}/trend`             | Managers of that unit, admins. Org totals per day, no people.          | BE-3   |
| `GET /v1/leaders/{managerId}/rollup?depth=` | That manager and their chain, admins. Writes `access_log` per report.  | BE-3   |
| `GET /v1/engineers/{engineerId}`            | The engineer, their chain as of the date, admins. Writes `access_log`. | BE-2   |
| `GET /v1/admin/access-log`                  | Admins                                                                 | BE-2   |
| `GET /v1/skills/adoption`                   | Managers (scoped to subtree), admins                                   | BE-3   |
| `GET /v1/fleet/health`                      | Admins                                                                 | BE-4   |
| `GET /v1/practice/health`                   | Managers (scoped to subtree), admins. Counts per rule, never people.   | BE-3   |
| `GET /healthz`, `GET /readyz`               | Anyone. Liveness, and readiness including Postgres.                    | done   |

## Conventions

- Errors are `application/problem+json` (RFC 9457):
  `{ "type": "about:blank", "title": "Forbidden", "status": 403, "detail": "...", "requestId": "..." }`.
  `requestId` matches the `X-Request-ID` response header and the API's log line
  ([observability.md](observability.md#request-ids)).
  `detail` says what broke and what to do. Build bodies with `api.problem()`
  from `packages/contracts`. Unknown routes are a 404 problem. A 5xx never
  carries the underlying error message; that goes to the log. A problem a
  client must tell apart from others carries a `type` from `api.ProblemType`,
  built with `api.typedProblem()`. Clients branch on `type`, never on `detail`.
- Limits (all in `src/config.ts`, `API_*` variables): 64 KiB bodies, 30s to
  receive a request, and 600 requests per caller per minute under `/v1` (429
  with `Retry-After`). The rate limit counts in memory, per instance. Move it
  to a shared store before running more than one instance.
- No CORS: only the dashboard's server calls the API. Helmet sets nosniff,
  `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`. HSTS only with
  `API_HSTS=true`, for when TLS terminates in front of the API.
- Dates are UTC days as `YYYY-MM-DD`. Ranges are `from` inclusive, `to` exclusive.
- Every cost comes with its coverage: `{ "costUsd": 1234.5, "costCoverage": 0.82 }`.
  `costUsd` is `null` when nothing could be priced.
- A `null` cost carries `unpricedReason`, an `api.UnpricedReason`:
  `no_price_for_model`, `no_credit_rate`, `no_gpu_config` or
  `usage_not_measured`. It is the reason the rollup job recorded for most of
  the unpriced requests under that total, ties going to the reason listed
  first. It is absent when no row has a reason yet, such as usage the rollup
  job has not priced, and never sent with a number.
- Every route that returns a cost accepts `?explain=true`: the org overview,
  the org trend, the leader rollup and `/v1/me/data`. It adds the
  `price_book` rows used and the usage each one priced. In the trend each
  day's cost is explained on its own, and in `/v1/me/data` each harness's.
  Any other value of `explain` is a 400. Line items sum to the total.
  Each cost then carries `explain`, a list of `api.CostLine` sorted by price
  id: the price row, the `quantity` it priced and the `costUsd` that came to.
  Both are exact decimal strings, and the lines' `costUsd` add up exactly to
  the total's `costUsd`. A price row used by two harnesses is one line in a
  total across harnesses.
- Coverage on a cost is the request-weighted share of usage that had a
  price (ADR 0005). A row the rollup job has not priced yet counts as
  unpriced. Costs come from the rollup rows as last priced, so changing a
  price changes these totals once the rollup job has run, and raw events are
  never touched.
- Every total carries its coverage: how much of the underlying data was
  actually measured, so a gap never reads as zero.
- No endpoint returns people ordered by volume. Distributions, not rankings.
- Unknown is `null`, never `0`.

### Small populations write the access log

An aggregate over a handful of people shows each of them as clearly as their
own page does. So when the population behind an aggregate route is under 5
people (`SMALL_POPULATION` in `services/api/src/access/small-population.ts`,
the same floor as the department skill share), a 200 writes one
`access_log` row per person in it, in the same transaction as the read. The
route value is the route template, such as `/v1/org/{orgUnitId}/overview`.
The numbers returned do not change. A 400, 403, 404 or 503 writes none.

The population per route:

| Route                                   | Population                                                                                                                                                                               |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/v1/org/{orgUnitId}/overview`, `trend` | Everyone in the unit's subtree whom the caller could see on the first day or any rolled-up day of the range: the response's `engineers`.                                                 |
| `/v1/leaders/{managerId}/rollup`        | The leader's subtree as the caller could see it in the range (`total.engineers`), and separately each team in `teams`. A team under 5 logs its members even when the total is 5 or more. |
| `/v1/skills/adoption`                   | `totals.engineersInScope`: the caller's reports on the first day or any rolled-up day of the range, or everyone for an admin.                                                            |
| `/v1/practice/health`                   | `totals.engineersInScope`, counted the same way through the last evaluated day.                                                                                                          |

A person is logged once per request, however many of its groups they are
in. Breakdowns that count people with a property, such as findings per
department, are not populations and do not log. `/v1/fleet/health` lists
device owners, not usage, and does not log.

### Organization and leader rollups

Example: `GET /v1/org/synthetic-unit/overview?from=2026-12-01&to=2026-12-08`.
The response includes per-harness sessions, tokens and token coverage,
and a distribution of session starts. A unit covers its whole subtree of
the department tree. Use
`GET /v1/leaders/synthetic-lead/rollup?from=2026-12-01&to=2026-12-08&depth=2`
for the same range across the requested leader's subtree. The depth controls
which management levels appear in the team breakdown.

`GET /v1/org/synthetic-unit/trend?from=2026-12-01&to=2026-12-08` returns the
same org's totals per UTC day (`api.OrgTrend`): active engineers, sessions
started, tokens, credits and cost with its coverage. Only days with a finished
rollup are listed. A day the rollup has not reached is left out, not sent as
zeros. Scope and access match the overview.

The API reads the rollups under `app.protect()`
(`db/migrations/20261217000000_protect_rollups.sql`). If the policies or read
grants are missing, these routes return 503. BE-4 supplies pricing.

The leader rollup lists the leader's direct reports as of the last day of the
range in `directReports`, by name, so the dashboard can link each one to their
engineer page. A report is listed only if the caller may view them on that
day, by the same `app.can_view` rule as `/v1/engineers/{engineerId}`. Each
carries enablement signals only: the harnesses they used and how many
installed skills they never used, counted from the days the caller may see.
No volume, and never ordered by usage. Naming a person with signals is a view
of them, so each listed report writes one `access_log` row in the same
transaction, with the route template `/v1/leaders/{managerId}/rollup`.

Synthetic organization response:

```json
{
  "orgUnit": { "id": "synthetic-unit", "name": "Synthetic unit" },
  "range": { "from": "2026-12-01", "to": "2026-12-08" },
  "dataThrough": "2026-12-07",
  "engineers": 1,
  "activeEngineers": 1,
  "harnesses": [
    {
      "harness": "cursor",
      "activeEngineers": 1,
      "sessions": 1,
      "tokens": 40,
      "tokenCoverage": 0.5,
      "credits": null,
      "cost": { "costUsd": null, "costCoverage": 0 }
    }
  ],
  "cost": { "costUsd": null, "costCoverage": 0 },
  "sessionsPerEngineer": {
    "p50": 1,
    "p90": 1,
    "buckets": [{ "from": 1, "to": 1, "engineers": 1 }]
  },
  "subagentShare": null
}
```

Synthetic leader response:

```json
{
  "manager": { "id": "synthetic-lead", "name": "Synthetic lead" },
  "chain": [],
  "depth": 2,
  "range": { "from": "2026-12-01", "to": "2026-12-08" },
  "dataThrough": "2026-12-07",
  "total": {
    "engineers": 1,
    "activeEngineers": 1,
    "sessions": 1,
    "cost": { "costUsd": null, "costCoverage": 0 },
    "subagentShare": null
  },
  "teams": [],
  "directReports": [
    {
      "engineerId": "synthetic-engineer",
      "name": "Synthetic Engineer",
      "harnesses": ["cursor"],
      "skillsInstalled": 2,
      "skillsNeverUsed": 1
    }
  ]
}
```

### Practice health

`GET /v1/practice/health?from=2026-12-01&to=2026-12-08` returns
`api.PracticeHealth`: per practice rule, how many engineers in the caller's
scope had a finding, by day and by department. It never names anyone.
Managers see their reports as of each day, admins everyone. Rules come from
`app.practice_rule`, sorted by name, and findings from
`app.antipattern_finding`.

- The rule catalog comes from migration `20261218090000_practice_rule_catalog`
  (docs/tickets.md, Practice findings). With no rows the route answers 503
  with `type` `ProblemType.RuleCatalogMissing`.
- The daily rollup evaluates the rules (`services/api/src/jobs/practice-rollup.ts`)
  and records the day in `app.practice_evaluated_day`. Only those days count.
  `dataThrough` is the last of them, and with none in the range `dataThrough`
  is null, `rules` is empty, and `totals.activeEngineers`,
  `engineersWithFindings` and `engineersWithCritical` are null, never zeros.
- Findings are read under the same access rule as the other rollups.

### Skill adoption

`GET /v1/skills/adoption?from=2026-12-01&to=2026-12-08` reports installs
as of the last available day. The active count includes users who remain
installed. Historical invocation counts include people who uninstalled.
A partial inventory can add evidence of an install. Only an explicitly
complete snapshot for the same scope clears a prior install.

The same migration protects the skill facts and grants the API read access.
The collector sends the per-skill inventory at L1 (ADR 0015). Skills outside
the catalog arrive as `custom`, and names at L0 as `withheld`. Neither is a
real skill, so the rollup leaves both out: they never appear as a skill row,
in `skillsInstalled` or `suggestedSkills`, or in the totals. The collector
sends `complete_skill_scopes` as `user` and `plugin` at L1, so a skill removed
from those scopes stops counting from that snapshot's day. Workspace skills are never
cleared this way.

Synthetic skill response after one engineer uninstalled:

```json
{
  "range": { "from": "2026-12-01", "to": "2026-12-08" },
  "dataThrough": "2026-12-07",
  "totals": {
    "engineersInScope": 3,
    "engineersWithSkills": 2,
    "engineersUsingSkills": 2,
    "engineersUsingLast7Days": 2,
    "trend": [{ "day": "2026-12-02", "engineersUsingSkills": 2 }]
  },
  "skills": [
    {
      "skillId": "synthetic-review",
      "name": "Synthetic review",
      "harness": "claude-code",
      "installedEngineers": 2,
      "activeEngineers": 1,
      "invocations": 2,
      "medianDaysToFirstUse": 1,
      "trend": [{ "day": "2026-12-02", "activeEngineers": 2 }],
      "departments": [
        { "orgUnitId": "synthetic-unit", "name": "Synthetic unit", "activeEngineers": 2 }
      ]
    }
  ]
}
```

### Your own data

`GET /v1/me/data?from=&to=&cursor=` answers "what do you hold about me" for
the caller and nobody else. It has no engineer parameter. With no range it
covers the last 30 UTC days, today included. A range is at most 366 days.

- `devices`: the caller's enrolled devices. `agentVersion` is from the
  device's latest upload.
- `harnesses`: active days and sessions per harness, counted from the
  caller's events. `tokens`, `credits` and `cost` are summed from the same
  rollup rows managers see. A sum over rows that never recorded the value
  is `null`.
- `events`: the rows behind those numbers, newest first, 100 per page. Each
  names the payload fields that were stored, never their values. Pass
  `nextCursor` back as `cursor` for the next page.
- `roles`: what the API treats the caller as today (`engineer`, `manager`,
  `platform_admin`). The dashboard uses it to pick the landing page and hide
  pages the caller cannot open. Every route still checks access itself.
- A caller with no directory row gets 404.

Viewing yourself here does not write `access_log`.

### One engineer

`GET /v1/engineers/{engineerId}?from=&to=` is allowed for the engineer,
anyone above them in `manager_edge` on the last day of the range, and
platform admins. Everyone else gets 403, whether or not the ID exists, so the
route cannot be used to test for people. An admin asking for an unknown ID
gets 404.

- Rows inside the range are filtered by their own date with
  `app.can_view`. After a reorg on day R, the new manager sees days from R on
  and the old manager sees days before R, for any range they may open.
- `chain` is the management chain on the last day of the range, top first.
- `skillsInstalled` is from the last day in the range with an install
  snapshot the caller may see. `invocations` sums the caller-visible days.
- `suggestedSkills` are skills that people in the engineer's department used
  in the range and the engineer does not have installed on the
  `skillsInstalled` day. `departmentActiveShare` is the share of the
  department's people who used the skill, the whole department, not only the
  caller's subtree. The department is the engineer's current one, and it
  includes people who left during the range. It comes from
  `app.department_skill_share`, which returns shares only. A department under
  5 people gets none, and a skill under 3 users is left out. A caller who can
  see all but 1 to 4 people in the department gets none either, since they
  could subtract what they see and learn what the rest used. A person counts
  as seen only if the caller can see them on every day of the range. Ordered
  by share, then name.
- Every 200 writes exactly one `access_log` row in the same transaction as
  the read, viewing yourself included. A 400, 403 or 404 writes none.

### Access log

`GET /v1/admin/access-log?from=&to=&subject=&cursor=` is for platform
admins, checked in the route and again by the table's row-level security.
Newest first, 100 per page. `subject` narrows to views of one engineer.
`total` counts the whole range. Reading the log does not write the log.
See [runbooks/access-log-review.md](runbooks/access-log-review.md).

```json
{
  "range": { "from": "2026-12-01", "to": "2026-12-08" },
  "entries": [
    {
      "viewedAt": "2026-12-03T15:04:05.000Z",
      "viewer": { "id": "e-1002", "name": "Synthetic manager" },
      "subject": { "id": "e-1007", "name": "Synthetic engineer" },
      "route": "/v1/engineers/{engineerId}"
    }
  ],
  "total": 1,
  "nextCursor": null
}
```

### Fleet health

`GET /v1/fleet/health?from=&to=` is for platform admins. Anyone else gets 403.
With no range it covers the last seven UTC days, today included. It returns
`api.FleetHealth`.

- The fleet is every device with at least one row in `ingest_batch` whose
  owner has not left. A device no engineer is mapped to is counted in
  `devices.unassigned` and never listed, because a list row needs an owner.
- `devices.silent` and `silentDevices` are devices with no upload for more
  than 24 hours. `devices.quiet` and `quietDevices` are the ones past 72
  hours. Both lists are sorted by owner name.
- `agentVersions` comes from each device's latest upload, newest version first.
- `uploads` and `rejections` are counted from `ingest_batch` and
  `ingest_rejection` over the range. `dataThrough` is the last finished UTC
  day with an upload.
- `harnesses` counts devices per harness from events in the range. The
  collector's own events are left out.
- `bufferEvictions` sums `buffer.evicted` over the `daemon_heartbeat` events
  in the range. It is `null` when no heartbeat arrived.
- `credentialsExpiring` counts fleet devices whose newest unrevoked
  credential has expired or expires within 7 days. A departed owner's device
  is not counted.
