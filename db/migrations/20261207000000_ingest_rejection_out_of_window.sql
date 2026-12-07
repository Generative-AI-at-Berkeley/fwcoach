-- migrate:up transaction:false

-- Adds the out_of_window reason: occurred_at more than 13 months back or more
-- than a day ahead (services/ingest-mock/src/window.ts). Its own reason, not
-- invalid_schema, so fleet health shows a device with a bad clock as that and
-- not as a broken collector.
--
-- Outside a transaction so the wider check is validated without blocking
-- reads (it takes a share update exclusive lock), and the old check is only
-- dropped once the new one holds. If this stops halfway, rerunning it from the
-- step that failed is safe: each statement is checked before the next.
alter table app.ingest_rejection add constraint ingest_rejection_reason_wide
  check (reason in ('invalid_schema', 'not_base64', 'not_json', 'too_large', 'out_of_window'))
  not valid;
-- squawk assumes every migration runs in a transaction (.squawk.toml), but
-- this one opts out above, so the validate does not block reads.
-- squawk-ignore constraint-missing-not-valid
alter table app.ingest_rejection validate constraint ingest_rejection_reason_wide;
-- Widening: the dropped check is a strict subset of the one just validated,
-- so no guarantee clients rely on goes away.
-- squawk-ignore ban-drop-constraint
alter table app.ingest_rejection drop constraint ingest_rejection_reason;
-- Back to the original name. Nothing refers to a constraint by name except
-- error messages and tests, which expect this one.
-- squawk-ignore renaming-object
alter table app.ingest_rejection rename constraint ingest_rejection_reason_wide to ingest_rejection_reason;

-- migrate:down transaction:false

-- Refuses while any out_of_window row exists: the table is append-only, so
-- those rows cannot be removed to make the old check hold. Checked first, so a
-- refused rollback changes nothing (this runs outside a transaction, and a
-- failed validate would otherwise leave the narrow check behind).
do $$
begin
  if exists (select 1 from app.ingest_rejection where reason = 'out_of_window') then
    raise exception 'Cannot roll back: app.ingest_rejection has out_of_window rows.'
      using hint = 'They are append-only. Drop their monthly partitions first, or leave this migration applied.';
  end if;
end
$$;
alter table app.ingest_rejection add constraint ingest_rejection_reason_narrow
  check (reason in ('invalid_schema', 'not_base64', 'not_json', 'too_large'))
  not valid;
alter table app.ingest_rejection validate constraint ingest_rejection_reason_narrow;
alter table app.ingest_rejection drop constraint ingest_rejection_reason;
alter table app.ingest_rejection
  rename constraint ingest_rejection_reason_narrow to ingest_rejection_reason;
