# Local development

## Setup

```sh
corepack enable            # gives you the pnpm version pinned in package.json
pnpm install
cp .env.example .env
```

Needs Node 24 (`.nvmrc`; 22 works), Docker, and Python 3. Optional:
`brew install gitleaks` so the pre-commit hook scans for secrets.

## Run things

```sh
pnpm dev:infra             # Postgres 18 on localhost:5432
pnpm db:up                 # apply migrations
pnpm dev:ingest            # mock pipeline on :4318, reloads on change
pnpm dev:api               # query API on :8080, reloads on change
```

Try them:

```sh
curl localhost:4318/readyz
curl localhost:8080/readyz
curl -H 'X-Dev-Engineer: E1' localhost:8080/v1/me/data
curl localhost:9464/metrics    # API metrics, own port, localhost only
curl localhost:9465/metrics    # ingest-mock metrics
```

The last one answers 501 until BE-2 serves the route. A 501 names the ticket
that owns it.

Collector:

```sh
pnpm --filter @fwcoach/collector status
pnpm --filter @fwcoach/collector dry-run    # prints the OTLP request, sends nothing
```

Every `dev`, `dry-run`, `status` and `job` script loads the root `.env` with
`--env-file-if-exists`. Variables already exported in your shell win.

`NODE_ENV=development` in `.env` is what lets the API use header auth. Without
it the API treats the run as production and exits with
`API_AUTH_MODE=local is refused when NODE_ENV=production`. An `.env` copied
before this change needs the line added. `API_ALLOW_HEADER_AUTH=true` only
helps under a non-production `NODE_ENV` such as the compose stack's `staging`.

## Whole stack in containers

```sh
docker compose up -d --build --wait
docker compose logs -f ingest-mock
docker compose down -v      # -v also deletes the database volume
```

The dashboard container is behind a profile, so it only starts when asked:

```sh
docker compose --profile dashboard up -d --build --wait
```

Prometheus and Grafana are behind the `observability` profile
([observability.md](../observability.md#see-it-locally)):

```sh
docker compose --profile observability up -d --build --wait
```

For a walkthrough on synthetic data, use `pnpm demo` instead ([demo.md](demo.md)).

Port already in use (a local Postgres, another project on 8080):

```sh
POSTGRES_PORT=55432 API_PORT=18080 docker compose up -d --wait
```

## Tests

For the rollup CLI, set `ROLLUP_DATABASE_URL` to a separate database login
that has been granted `fwcoach_rollup`. Keep the HTTP API on
`APP_DATABASE_URL`.

### Benchmark a midnight rebuild

Create and migrate a disposable database named `fwcoach_rollup_bench`.
As its owner, run `psql "$DATABASE_URL" -v day=YYYY-MM-DD -f scripts/load/rollup-bench.sql`
with a completed UTC day within retention. This seeds one million token
events across 100 synthetic engineers. Set the separate worker URL for that
same database, then time
`pnpm --filter @fwcoach/api job rollup --day YYYY-MM-DD`.
Record hardware, seed size, elapsed time and the seeded query plan in the PR.

For the BE-3 pipeline checks, use a disposable Compose database and export its
owner `DATABASE_URL`. Set `INGEST_URL` if the mock does not use port 4318.
These tests submit synthetic events and run the daily worker on their fixture day.
Use a disposable database for the rollup integration suite too. Its fixtures
exercise the worker's database-wide detail retention.

| Command         | Runs                                           | Needs                                                                                    |
| --------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `pnpm test`     | Unit tests                                     | nothing                                                                                  |
| `pnpm test:int` | `*.int.test.ts`                                | migrated Postgres, `DATABASE_URL`, `APP_DATABASE_URL` and `INGEST_DATABASE_URL` exported |
| `pnpm test:e2e` | `e2e/`                                         | the compose stack                                                                        |
| `pnpm check`    | lint, content lint, format, types, unit, build | nothing                                                                                  |

## Common problems

- **`Cannot find module '@fwcoach/contracts'` when running `node` directly.**
  Workspace packages resolve to `dist/` without the source condition. Use the
  `dev` scripts (they pass `--conditions=@fwcoach/source`) or run `pnpm build`.
- **`password authentication failed for user "fwcoach_api"`** (or
  `"fwcoach_ingest_svc"`). Your Postgres volume predates that user in
  `db/init/`. Run `docker compose down -v` and start again.
  This deletes local data.
- **dbmate says `DATABASE_URL` is missing.** It reads `.env` from the repo
  root. Run it through `pnpm db:*` from the root.
- **Content lint fails on a dash.** Your editor turned `--` into an em dash.
  Use a period or a plain hyphen.
