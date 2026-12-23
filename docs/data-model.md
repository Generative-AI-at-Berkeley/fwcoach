# Data model

Target schema. Each backend ticket writes the migrations for its own tables
and keeps its section of this doc in step: BE-1 ingestion, BE-2 identity,
org and audit, BE-3 facts and rollups, BE-4 price book and model aliases.
Starting point is spec 7.4, plus what the tickets and the Freshworks answers
added. The GitHub issues hold the full design for each table. Everything lives in the `app` schema.

```mermaid
erDiagram
  org_unit ||--o{ org_unit : parent
  org_unit ||--o{ engineer : department
  engineer ||--o{ manager_edge : reports
  engineer ||--o{ device : owns
  device ||--o{ event : sends
  ingest_batch ||--o{ event : contains
  ingest_msg ||--|| event : dedupes
  event }o--|| harness_dim : harness
  engineer ||--o{ session_fact : runs
  session_fact ||--o{ session_fact : "parent (subagent)"
  session_fact }o--|| model_dim : model
  engineer ||--o{ request_rollup_daily : ""
  engineer ||--o{ skill_usage_fact : ""
  skill_dim ||--o{ skill_usage_fact : ""
  engineer ||--o{ access_log : "viewed"
  ingest_batch ||--o{ ingest_rejection : rejects
  device ||--o{ device_credential : holds
```

## Identity and org

| Table          | Key columns                                                                                                        | Notes                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engineer`     | `employee_id` PK, `sso_subject` (unique), `work_email` (unique), `display_name`, `department_id` FK, `departed_at` | `sso_subject` maps OIDC `sub`. A directory export may lack it or a department ID. If so, `work_email` is the join key and a cost-center-like grouping stands in for department until confirmed.                                                                                                                                                                                                                |
| `org_unit`     | `id` PK, `parent_id`, `name`                                                                                       | Department tree.                                                                                                                                                                                                                                                                                                                                                                                               |
| `manager_edge` | `engineer_id` + `valid_from` PK, `manager_id`, `valid_to` (null = current, exclusive)                              | Effective-dated, in UTC days. A reorg closes rows and opens new ones, never updates history. Exclusion constraint `manager_edge_one_manager_per_day`: no overlapping ranges per engineer. Indexed by `manager_id` for walking down.                                                                                                                                                                            |
| `device`       | `device_id` PK, `engineer_id`, `registration_sha256`, `first_seen_at`, `last_seen_at`                              | One row per enrolled laptop, created by the device flow. `registration_sha256` (unique, 32 bytes, nullable) is the hash of the Jamf registration credential, so registering again finds the same device. The only source of an event's `engineer_id`. `engineer_id` is nullable until directory data maps the device; BE-2 adds its foreign key. Indexed by `engineer_id` and `last_seen_at` for fleet health. |

### Directory sync

`syncDirectory` (`services/api/src/directory/sync.ts`) loads a
`DirectorySource` into these tables in one transaction. Sources today are a
roster CSV (`csv.ts`) and in-memory records, which tests and the demo use
with `generateOrg`. The HR integration will be another source.

```sh
DIRECTORY_DATABASE_URL=... pnpm --filter @fwcoach/api job directory-sync roster.csv 2026-12-01
```

- The CSV needs `employee_id`, `work_email`, `display_name`, `manager_id`,
  `effective_from` and `department_id` or `cost_center`. `sso_subject` is
  optional. One line per person per effective date. A synthetic example is
  `services/api/src/directory/fixtures/roster.synthetic.csv`. Never commit a
  real roster.
- Loading the same roster again changes nothing.
- A new manager closes the person's current edge on the effective date and
  opens another. Closing sets `valid_to` on the open edge. No other edge is
  ever updated or deleted.
- A record that contradicts history already loaded (another manager on a
  loaded date, a change inside a closed span, or a date before the loaded
  history) fails the whole load with nothing written.
- The job connects with `DIRECTORY_DATABASE_URL`, a role that may write the
  org tables. `fwcoach_app` may not, so the API cannot change who sees whom.
- The date after the file is the roster's effective date: the day it was
  exported. A roster lists everyone employed that day, so anyone in
  `engineer` who is not in it has left. The load sets their `departed_at` to
  that day and closes their open edge on it, in the same transaction.
  Someone already marked keeps their first date, so reloading the same
  roster changes nothing.
- A departed person who is in a later roster is re-activated: `departed_at`
  goes back to null and a new edge to their latest manager opens on that
  roster's date. The edge closed when they left stays as it was.
- A roster dated on or before the start of a missing person's current edge,
  or before the end of one of their edges, would rewrite history and fails
  the whole load.
- OIDC sign-in refuses a departed engineer (see [api.md](api.md#auth)).
- `syncDirectory` takes the roster date as an argument. Tests and in-memory
  sources that load part of an org pass null, which marks nobody.

## Ingestion

| Table               | Key columns                                                                                                                                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ingest_msg`        | `msg_id` PK, `received_at`                                                                                                                           | The de-duplication key. Unpartitioned on purpose: Postgres requires the partition key in every unique index on a partitioned table, so `event` alone could only be unique on `(msg_id, occurred_at)`. That breaks if a collector fix re-sends the same `msg_id` with a corrected timestamp. Pruned with the event partitions, plus a margin.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `event`             | `msg_id`, `occurred_at` (PK together), `received_at`, `device_id`, `engineer_id`, `harness`, `event_type`, `session_id`, `batch_id`, `payload jsonb` | Raw v2 events. Partitioned by month on `occurred_at`, one partition per UTC month named `event_YYYY_MM`. A row is inserted only after its `msg_id` is claimed in `ingest_msg`. `engineer_id` is copied from the sending device at upload, never read from the payload; it is null while the device has no engineer. Its foreign key comes with BE-2's `engineer`. `batch_id` points at `ingest_batch.id` without a foreign key: the batch row is written last in the same transaction, and the two are pruned separately. `harness` is plain text so an unknown value from the pipeline never fails an insert. Indexes: `(occurred_at)` for BE-3's one-day rebuilds, `(engineer_id, occurred_at)` for `/v1/me/data` and row-level security. Kept 13 months. |
| `ingest_batch`      | `id` + `received_at` PK, `device_id`, `agent_version`, `request_id`, `records`, `accepted`, `duplicates`, `rejected`, `status`                       | One row per processed upload, written last in the same transaction as its events. Counts are bigint and must add up (`accepted + duplicates + rejected = records`). `status` is generated from them: `ok` (nothing rejected), `partial`, or `rejected` (nothing stored). `request_id` matches the batch to its log line. Partitioned by month on `received_at` and kept 13 months: at one upload per device every five minutes it grows by millions of rows a month. Indexed by `received_at` and `(device_id, received_at desc)` for fleet health. No foreign key to `device`: a partitioned table's foreign key costs a check per insert on the hottest table, and upload history should outlive a deleted device.                                        |
| `ingest_rejection`  | `id` + `received_at` PK, `batch_id`, `device_id`, `record_index`, `msg_id` (when decodable), `reason`, `payload_sha256`                              | Every record not stored, with why. Never the payload, only a 32-byte hash of it. `reason` is one of `invalid_schema`, `not_base64`, `not_json`, `too_large`, `out_of_window` (checked, and matched by `RejectionReason` in the contract). `out_of_window` is a record dated more than 13 months back or more than a day ahead. `record_index` is the record's position in the OTLP request, matching the `partialSuccess` message. Foreign key `(batch_id, received_at)` to `ingest_batch`, checked at commit so the batch row can be written last; sharing `received_at` keeps a rejection in its batch's month. Append-only, partitioned by month on `received_at`, kept 13 months. Fleet health (BE-4) reads it.                                         |
| `device_credential` | `credential_sha256` PK (32 bytes), `device_id` FK, `issued_at`, `expires_at`, `revoked_at`                                                           | Hashes only, checked to be 32 bytes. Valid when `revoked_at` is null and `expires_at` is in the future. Two rows overlap briefly during rotation so a sleeping laptop is not locked out. Deleted with their device.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `retention_run`     | `id` PK, `ran_at`, `dry_run`, `cutoff`, `partitions_dropped text[]`, `rows_purged`                                                                   | One row per retention job run, dry runs included, so deletion is auditable and a live run can be compared with the dry run before it. Append-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### How ingest-mock writes events

`PostgresEventStore` (`services/ingest-mock/src/store/postgres-store.ts`)
writes each upload in one transaction: claim the batch's distinct `msg_id`s
in `ingest_msg` in sorted order with `on conflict do nothing`, then insert
only the claimed events into `event`. Sorting keeps concurrent uploads that
share IDs from deadlocking. Missing month partitions are created before the
transaction, so their lock is never held while a batch is written. A
connection, shutdown, deadlock or serialization error becomes a 503, since
nothing was committed and a retry is safe. A property test replays random
batches from concurrent submitters and checks every distinct `msg_id` is
stored exactly once. It connects as `fwcoach_ingest_svc`
(`INGEST_DATABASE_URL`), the only login that may insert into `event`.

- The app rejects any record whose `occurred_at` is more than 13 months back
  or more than a day ahead, before the store sees it. Each distinct month can
  create a partition, so without the bound one upload could create dozens.
- Partition creation runs as its own short statement, so
  `ensure_event_partitions`' lock ("held until the caller's transaction
  ends") is released at once. The migration comment predates that and is
  not edited, since merged migrations are never edited.
- The store caches months it knows exist. If one turns out to be gone
  (retention dropped it), the insert fails with `23514`, the store forgets
  those months and retries once, recreating the partition.
- Each upload also writes one `ingest_batch` row with its counts and one
  `ingest_rejection` row per record the app turned away, in the same
  transaction, and every stored event gets that `batch_id`. The batch row is
  written last, once the counts are known; the rejection foreign key is
  checked at commit. An upload where every record was rejected still gets a
  batch row, with `status = 'rejected'`.
- Rejection reasons: `not_base64`, `not_json` and `invalid_schema` repeat
  the decoder's checks in order, and `out_of_window` is the date window
  above. The payload hash is SHA-256 of the record's `bytesValue` exactly as
  sent, so a collector can match a rejection by hashing what it sent.
- The pool has an `error` listener. Without one, Postgres dropping an idle
  connection (restart, idle timeout) is an unhandled error and the process
  exits.

### Event partitions

`app.ensure_event_partitions(from_month date, months int)` creates the missing
monthly partitions covering `[from_month, from_month + months)` and returns how
many it created. It is idempotent and runs as the owner (`security definer`),
because the service user does not own `app.event` and so cannot create its
partitions. `fwcoach_app` may execute it; it cannot create tables itself.

- The migration creates last month, this month and the next two.
- The ingest store calls it for any month in a batch that has no partition
  yet, so an old or future-dated event is stored, never rejected.
- A scheduled job keeps two months ahead, so the common path never runs DDL.
- When a partition looks missing it takes a transaction-level advisory lock
  for it and checks again, so two uploads that hit the same missing month at
  once both succeed. When the partition exists it takes no lock, so normal
  uploads never wait on each other.
- Bounds are UTC midnights. An insert for a month with no partition fails,
  which is why the store creates partitions before inserting.

`app.ensure_ingest_log_partitions(from_month, months)` does the same for
`ingest_batch` and `ingest_rejection`, creating both months together. When a month
is missing it locks `ingest_rejection` and then `ingest_batch` before creating
anything. That is the order uploads and the retention job take them, so the
three wait on each other and never deadlock.

Retention removes whole months older than 13 months, through
`app.drop_retention_partition`, which runs these steps and refuses a month
inside the window or a table that is not detail
([retention runbook](runbooks/retention.md)). For each month, in this order:

1. `drop table app.event_YYYY_MM`
2. `drop table app.ingest_rejection_YYYY_MM`
3. `alter table app.ingest_batch detach partition app.ingest_batch_YYYY_MM`
4. `drop table app.ingest_batch_YYYY_MM`

A batch partition cannot be dropped directly while `ingest_rejection` has its
foreign key to `ingest_batch`, even when no row references it. Detaching
first works, and the detach itself refuses while any rejection still points
at the month, which is why rejections go first. Never `drop ... cascade` a
batch partition: it removes the foreign key from the parent too. Dropping a
partition is DDL, not a delete, so `ingest_rejection` stays append-only row
by row while still expiring. Every run is recorded in `retention_run`.

## Facts and rollups (built by BE-3 jobs)

The daily token job writes `request_rollup_daily` at engineer, UTC day,
harness and model grain. `rollup_day` records successfully completed days,
including empty days. The worker reads raw events under the
`fwcoach_rollup` role. The API reads the per-engineer facts and rollups
under `app.protect()` (`20261217000000_protect_rollups.sql`), so a report
query returns only rows the caller may see on each row's day.

`session_activity_daily` keeps the retained observations behind the
`session_fact` view. Refreshing one day leaves the other observations for
the same session intact. The ingest insert queues affected days in the same
transaction. The default worker drains completed queued days before rebuilding
yesterday and purges session detail outside the retention window.

The skills rebuild saves scoped install observations and daily invocation
counts. An install observation stores only the skill ID, name and scope.
The producer must explicitly identify complete scopes before a snapshot
can clear earlier presence. The worker materializes installs per report day
so a change in management does not hide a still-installed skill. When the
detail retention boundary advances, the worker keeps only the last known
presence per device and purges older individual observations. Completed
daily install and invocation summaries remain available. A per-skill
first-observed day preserves activation latency without device or event
detail and uses the same date-scoped access policy.

| Table                  | Grain                            | Notes                                                                                                                                                                                                                                                                                                                                           |
| ---------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_fact`         | one session                      | engineer, harness, repo name, start, end, request count, token totals, credit totals, `cost_usd` (nullable), `cost_source`, end reason, `parent_session_id`, `is_subagent`, `is_orphan`. Kept 13 months.                                                                                                                                        |
| `request_rollup_daily` | engineer x day x harness x model | Counts, tokens by class, credits, cost and cost coverage, subagent share broken out. Kept indefinitely.                                                                                                                                                                                                                                         |
| `skill_usage_fact`     | engineer x skill x day           | Invocation count, `installed` flag so adoption is distinct from availability. Kept indefinitely.                                                                                                                                                                                                                                                |
| `antipattern_finding`  | engineer x rule x day            | Count of findings, more than 0. Severity is fixed per rule in `practice_rule` (id, name, description, guidance, severity), seeded by migration. The daily rollup replaces a day's rows and records the day in `practice_evaluated_day`, so a day with no rows there was never checked. Same row-level policy as the other per-engineer rollups. |
| `rollup_dirty_day`     | day                              | Days that need rebuilding: late events (BE-1 marks them) or a price change (BE-4). The nightly job drains it first.                                                                                                                                                                                                                             |

## Dimensions and reference data

| Table         | Notes                                                                                                                                                                                                                                                                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `harness_dim` | claude-code, cursor, cursor-agent, kiro.                                                                                                                                                                                                                                                                                                     |
| `model_dim`   | Model IDs as reported, plus a normalised family.                                                                                                                                                                                                                                                                                             |
| `skill_dim`   | De-duplicated by content hash plus ID. Carries the InstalledSkill fields.                                                                                                                                                                                                                                                                    |
| `model_alias` | `alias`, `price_key`, `source`. Maps a reported model ID to a `price_book` key. Exact match only: an unknown ID stays unpriced, never fuzzy-matched. Insert-only.                                                                                                                                                                            |
| `price_book`  | `kind` (token, credit, gpu), `key` (model, provider or deployment), `token_class`, `unit_price_usd`, `unit`, `source`, `effective_from`, `effective_to`. Insert-only: a price change is a new row, and for a day the row with the latest `effective_from` wins, then the highest `id`. Seeded from `db/seeds/price_book.json`. See ADR 0005. |

## Audit

| Table        | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `access_log` | `id` PK, `viewer_id`, `subject_id`, `route`, `viewed_at`. Written in the same transaction as every individual-detail read, and as every aggregate read over fewer than 5 people (one row per person, `route` is the aggregate's template). Append-only. Row-level security lets platform admins read it and lets a caller insert only rows where `viewer_id` is themselves. No foreign keys, so a row outlives a departed engineer. Not subject to the 13-month purge without a separate decision. |

### Rejection reasons today

The `reason` values above are the plan. What the code does today, for BE-1 to
map:

| Case                             | What happens now                                       | Planned `reason`                                                                                                                  |
| -------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `body.bytesValue` is not base64  | Record rejected, error `body.bytesValue is not base64` | `not_base64`                                                                                                                      |
| Base64 that is not JSON          | Record rejected, error `body is not base64 JSON`       | `not_json`. Ours, not in the original plan: it points at a collector encoding bug, where `invalid_schema` points at format drift. |
| JSON that fails the event schema | Record rejected with the Zod error                     | `invalid_schema`                                                                                                                  |
| Request body over 5 MiB          | Whole request refused with 413, no per-record result   | `too_large` can only be recorded per batch, not per record                                                                        |

Rejected records come back in the OTLP `partialSuccess` field of the
response. Nothing writes `ingest_rejection` yet (BE-1).

## Access control in the database

Row-level security on every table with per-engineer rows. The API sets
`app.engineer_id` and `app.roles` per transaction with `set local`
(`withCaller`). A row is visible when it belongs to the caller, to someone in
the caller's subtree as of the row's date, or when the caller is a platform
admin. The API role does not own the tables, so RLS applies to it.

The rule is SQL, written once in
`db/migrations/20261214030100_access_rule.sql`:

| Function                                           | What it answers                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.reports_to(viewer, subject, as_of)`           | Is `viewer` strictly above `subject` in `manager_edge` on that day. A recursive walk up the chain. A cycle in bad data ends, it does not loop.                                                                                                                                                                                                                                                  |
| `app.can_view(viewer, roles, subject, as_of)`      | The whole rule: self, or `platform_admin` in `roles`, or `reports_to`. An empty or null viewer is always refused. RLS policies and `AccessPolicy` both call this.                                                                                                                                                                                                                               |
| `app.protect(table, engineer_column, date_column)` | Enables and forces RLS on a table and adds the `individual_read` policy, which calls `app.can_view` with the row's engineer and date. Only migrations may execute it.                                                                                                                                                                                                                           |
| `app.department_skill_share(subject, from, to)`    | Share of `subject`'s department that used each skill in `[from, to)`. Refuses a caller who may not view `subject` on the last day. Runs as `fwcoach_department_share`, the only role besides the rollup worker that reads every `skill_usage_fact` row. Returns nothing under 5 people, nothing when the caller cannot see 1 to 4 of them on some day of the range, and no skill under 3 users. |

Every ticket with a per-engineer table calls `app.protect()` in the
migration that creates it, instead of writing its own policy:

```sql
select app.protect('app.request_rollup_daily', 'engineer_id', 'day');
```

- The date column is a `date` or a `timestamptz` (read as a UTC day). Leave
  it out for a table with no date, and the rule uses today.
- The policy covers `select` only. With RLS on, a command with no policy is
  refused, so a role that writes the table needs its own insert policy,
  added on purpose in that table's migration.
- A query with no caller set sees no rows.
- `manager` in `app.roles` grants nothing. Only `manager_edge` does.

`org_unit`, `engineer` and `manager_edge` are read-only for `fwcoach_app`,
because they decide who sees whom. The directory sync writes them as a
separate role.

`protected-tables.int.test.ts` fails when a table the API role can read has
an `engineer_id` column and no `individual_read` policy, unless it is listed
there with a reason.

`app.event` and `app.device` are under `app.protect()`
(`20261222100000_event_device_rls.sql`), with one policy per role:

| Role                                    | `app.event`                                                                                                                                   | `app.device`                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `fwcoach_app` (the API)                 | Reads rows `app.can_view` allows on the event's UTC day. Platform admins also read events with no engineer, for fleet health. Writes nothing. | Reads rows `app.can_view` allows today. Writes nothing.                                                           |
| `fwcoach_ingest` (`fwcoach_ingest_svc`) | Inserts. Never reads: de-duplication is the claim in `ingest_msg`, which holds no engineer.                                                   | Reads, inserts, and updates `registration_sha256` and `last_seen_at` only. It cannot map a device to an engineer. |
| `fwcoach_rollup`                        | Reads every row.                                                                                                                              | Nothing.                                                                                                          |

Row-level policies on a partitioned table apply only through the parent, so
`fwcoach_app` has no privileges on the `event_YYYY_MM` partitions.
`app.ensure_event_partitions` revokes them on every partition it creates.

A differential test
(`services/api/src/access/reference-model.int.test.ts`) builds 500 random
org trees with reorgs and checks the SQL against a small TypeScript model of
the rule for every viewer, subject and day.

### Cost on rollup rows

`request_rollup_daily` carries four cost columns, filled by the rollup job in
the same transaction that rebuilds the day:

| Column                 | Meaning                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| `cost_usd`             | `numeric`. Null when nothing on the row could be priced. Never 0 as a stand-in.                                |
| `cost_coverage`        | Share of the row's requests whose usage had a price, 0 to 1. Null until the row has been priced once.          |
| `cost_price_ids`       | The `price_book` rows used, so any total can be explained (`?explain=true`).                                   |
| `cost_unpriced_reason` | `no_price_for_model`, `no_credit_rate`, `no_gpu_config` or `usage_not_measured`. Null when the row is covered. |

A row with credits is priced in credits, keyed by harness, and its tokens
are not priced as well. A row with only a token total and no per-class
counts cannot be priced, because input and output cost different amounts.

Inserting into `price_book` queues every rolled-up day the new row covers in
`rollup_dirty_day`. Inserting into `model_alias` queues every rolled-up day.
The next `job rollup` rebuilds those days and prices them again. Raw events
are read, never written. A queued day older than the raw event retention
window is dropped from the queue, because it can no longer be rebuilt: its
cost stays as it was last computed.

The rollup worker can update the cost columns and no others.

## Append-only tables

The baseline gives `fwcoach_app` select, insert, update and delete on every
new table. Audit tables must not allow the last two. A migration opts a table
out with `select app.append_only('app.access_log')`. It revokes update, delete
and truncate from `fwcoach_app`, and adds triggers that raise on any update,
delete or truncate, so even the owner or a superuser gets an error instead of
quietly rewriting history. Dropping a partition still works, which is how
retention removes old data.

`ingest_rejection` and `retention_run` (BE-1) and `access_log` (BE-2) are
append-only. If a purge of one of these is ever decided, its migration
drops the `append_only` trigger first, which makes the change visible in
review.

## Timeouts for services

Login users in `fwcoach_app` get `statement_timeout` 30s, `lock_timeout` 5s
and `idle_in_transaction_session_timeout` 60s at the role level
(`db/migrations/20261127000100_app_role_timeouts.sql`, which explains the
values). This is the backstop. The API pool sets its own in
`services/api/src/db.ts`. Postgres reads role settings from the login user,
not from its groups, so a login user added to `fwcoach_app` after that
migration needs the same three `alter role ... set` lines. A job that needs a
longer query runs `set local statement_timeout` inside its transaction.
