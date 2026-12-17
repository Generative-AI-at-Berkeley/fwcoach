# e2e

The acceptance criteria from spec 7.7 as tests. Every ticket owns its own checks here, tagged with its ID.
AG-1 owns the runner and the synthetic traffic.

```sh
docker compose up -d --wait
pnpm test:e2e
docker compose down -v
```

CI runs this on every PR (the `e2e` job in `.github/workflows/ci.yml`),
which also proves the images build and the stack comes up healthy. Until each
ticket lands, its todos show what is left.

## The runner

`runner.ts` is what every check in `pipeline.e2e.test.ts` starts from. The
file's `beforeAll` waits for the stack, builds the org, generates the day and
replays it once clean, once contaminated and once for the sent log, so a ticket's check only has to
query.

| Helper                       | What it does                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waitForStack()`             | Waits for ingest-mock and the API to answer `/readyz`, with ingest-mock on the Postgres store. Throws a clear error otherwise.                                                                                                                                                                                                                                                    |
| `syntheticOrg()`             | `generateOrg()` from testkit (BE-2) once it stops throwing "not implemented". Until then AG-1's fixture in `fixture-org.ts`: ten engineers in three departments. The org is not written to Postgres yet (BE-2).                                                                                                                                                                   |
| `DAY`, `SEED`                | The replayed day (yesterday, UTC) and the seed. Pass both to `generateDay()`.                                                                                                                                                                                                                                                                                                     |
| `replayDay(traffic)`         | Passes each device's events through the collector's content policy at the default level, then uploads them through its own `DiskBuffer`, `flushOnce` and `HttpUploader`, with the token ingest-mock maps to that device. Returns each device's upload outcomes. Throws if the policy drops a generated event.                                                                     |
| `replayContaminated(device)` | Turns a device's events back into adapter observations with prompt text, file paths and unlisted keys injected at every depth, under new event IDs, and runs them through `collectOnce` (normalize, then the content policy) and `flushOnce` as the daemon does. Returns the IDs ingest accepted. `INJECTED` lists the strings it injects. The privacy check scans what survives. |
| `replayShown(device)`        | Replays a device's day as clean adapter observations under new event IDs, through `collectOnce` into a `DiskBuffer` and `flushOnce` through `recordSent`, as `fwcoach run --once` does. Returns what `--dry-run` printed between the two and what `fwcoach show` reads from the sent log after.                                                                                   |
| `query(sql, params)`         | A parameterised query against the stack's Postgres, as the owner, so it reads past row-level security.                                                                                                                                                                                                                                                                            |
| `closeDb()`                  | Ends the pool. Already called in `afterAll`.                                                                                                                                                                                                                                                                                                                                      |

`replayDay` leaves `traffic.oversized` to BE-1's check. The defaults match
the compose stack, and `INGEST_URL`, `API_URL` and `DATABASE_URL` override
them (see `config.ts`).

## Dashboard smoke test

Playwright, in `dashboard/`. Boots the built dashboard in mock mode and visits
every page in `apps/dashboard/src/app`. It needs no stack. CI runs it in the
`dashboard-smoke` job.

```sh
pnpm --filter "@fwcoach/dashboard..." build
pnpm --filter @fwcoach/e2e exec playwright install chromium   # once
pnpm test:dashboard        # SMOKE_PORT=3101 if 3100 is taken
```

A new page fails the coverage check until it gets a row in `dashboard/smoke.spec.ts`.

`dashboard/views.spec.ts` has one check per view from spec 7.6. It reads the
response the page fetched through the proxy and expects those numbers on
screen, then nulls fields in that response and expects "Not measured" or
"Not priced". A new number on a view gets a line there.

The same checks run against the real API. Start the stack with `pnpm demo`,
which puts its dashboard in api mode, then point the checks at it. The smoke
test is left out, because it visits IDs from the mock org.

```sh
DASHBOARD_URL=http://localhost:3000 pnpm test:dashboard
```
