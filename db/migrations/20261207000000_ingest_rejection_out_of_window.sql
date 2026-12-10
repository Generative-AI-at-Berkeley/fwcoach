-- migrate:up

-- Adds the out_of_window reason: occurred_at more than 13 months back or more
-- than a day ahead (services/ingest-mock/src/window.ts). Its own reason, not
-- invalid_schema, so fleet health shows a device with a bad clock as that and
-- not as a broken collector.
--
-- Add the wider check, validate it, and only then drop the old one, so there
-- is never a moment with no check. It all runs in one transaction, so the
-- locks are held together until the end. That is brief: ingest_rejection
-- writes are short and the table is small.
alter table app.ingest_rejection add constraint ingest_rejection_reason_wide
  check (reason in ('invalid_schema', 'not_base64', 'not_json', 'too_large', 'out_of_window'))
  not valid;
-- In the same transaction as the add (see above). Accepted: the
-- table is small and the lock lasts as long as one scan of it.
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

-- migrate:down

-- Refuses while any out_of_window row exists: the table is append-only, so
-- those rows cannot be removed to make the old check hold. Checked first, with
-- a clear message, rather than letting the validate fail.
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
