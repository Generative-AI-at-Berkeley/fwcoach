-- migrate:up

-- One row per run of the retention job, dry runs included, so every deletion
-- is auditable (ADR 0006, docs/runbooks/retention.md). Append-only: the audit
-- of what was deleted must not itself be deletable by a service.
create table app.retention_run (
  id bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  dry_run boolean not null,
  -- Everything older than this was in scope.
  cutoff timestamptz not null,
  -- Partition names, so a dry run can be compared with the live run after it.
  partitions_dropped text[] not null default '{}',
  rows_purged bigint not null default 0,
  constraint retention_run_rows_nonnegative check (rows_purged >= 0)
);

comment on table app.retention_run is
  'One row per retention job run, dry runs included. Append-only.';

select app.append_only('app.retention_run');

-- migrate:down

drop table app.retention_run;
