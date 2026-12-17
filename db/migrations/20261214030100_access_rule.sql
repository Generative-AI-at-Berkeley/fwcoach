-- migrate:up

-- The access rule (spec 7.5, 8, ADR 0010), written once. Row-level security
-- and the API's AccessPolicy both call these functions, so the two checks
-- cannot disagree.

-- True when `viewer` is above `subject` in the management chain on `as_of`.
-- Strictly above: nobody reports to themselves. `union` drops repeats, so a
-- cycle in bad directory data ends instead of looping.
create function app.reports_to(viewer text, subject text, as_of date) returns boolean
language sql stable parallel safe as $$
  with recursive chain as (
    select e.manager_id
      from app.manager_edge e
     where e.engineer_id = subject
       and e.valid_from <= as_of
       and (e.valid_to is null or e.valid_to > as_of)
    union
    select e.manager_id
      from app.manager_edge e
      join chain c on e.engineer_id = c.manager_id
     where e.valid_from <= as_of
       and (e.valid_to is null or e.valid_to > as_of)
  )
  select exists (select from chain where manager_id = viewer)
$$;

comment on function app.reports_to(text, text, date) is
  'Is viewer above subject in manager_edge on that day. See docs/data-model.md.';

-- `roles` is the comma-separated list the API sets in app.roles.
create function app.is_platform_admin(roles text) returns boolean
language sql immutable parallel safe as $$
  select 'platform_admin' = any (string_to_array(coalesce(roles, ''), ','))
$$;

-- The whole rule: yourself, your management chain on that day, or a platform
-- admin. No viewer means no access, so a query that forgot withCaller sees
-- nothing.
create function app.can_view(viewer text, roles text, subject text, as_of date) returns boolean
language sql stable parallel safe as $$
  select coalesce(viewer, '') <> ''
     and subject is not null
     and (
       viewer = subject
       or app.is_platform_admin(roles)
       or app.reports_to(viewer, subject, as_of)
     )
$$;

comment on function app.can_view(text, text, text, date) is
  'May viewer (with roles) see subject''s rows dated as_of. Used by app.protect policies and AccessPolicy.';

-- Opts a table with per-engineer rows into the rule. Other tickets call this
-- in the migration that creates the table:
--   select app.protect('app.request_rollup_daily', 'engineer_id', 'day');
-- The policy covers select only. With row-level security on, a role with no
-- policy for a command is refused, so whoever writes the table adds its own
-- insert policy on purpose. Without a date column the rule uses today (UTC).
create function app.protect(target regclass, engineer_column name, date_column name default null)
returns void
language plpgsql as $$
declare
  date_type regtype;
  as_of text := '(now() at time zone ''UTC'')::date';
begin
  if not exists (
    select from pg_attribute
     where attrelid = target and attname = engineer_column and attnum > 0 and not attisdropped
  ) then
    raise exception 'app.protect: % has no column %.', target, engineer_column;
  end if;

  if date_column is not null then
    select atttypid::regtype into date_type
      from pg_attribute
     where attrelid = target and attname = date_column and attnum > 0 and not attisdropped;
    if date_type = 'date'::regtype then
      as_of := format('%I', date_column);
    elsif date_type = 'timestamptz'::regtype then
      -- A bare cast would use the session time zone and move rows near midnight.
      as_of := format('(%I at time zone ''UTC'')::date', date_column);
    else
      raise exception 'app.protect: %.% must be a date or timestamptz column.', target, date_column;
    end if;
  end if;

  -- regclass prints as a quoted, schema-qualified name, so %s is safe here.
  execute format('alter table %s enable row level security', target);
  -- Forced, so the table owner is held to the policy too.
  execute format('alter table %s force row level security', target);
  execute format('drop policy if exists individual_read on %s', target);
  execute format(
    'create policy individual_read on %s for select using ('
    'app.can_view(current_setting(''app.engineer_id'', true), current_setting(''app.roles'', true), %I::text, %s))',
    target, engineer_column, as_of);
end
$$;

comment on function app.protect(regclass, name, name) is
  'Enables and forces row-level security with the standard read policy. See docs/data-model.md.';

-- Functions are executable by PUBLIC by default. Only migrations call this.
revoke execute on function app.protect(regclass, name, name) from public;

-- migrate:down

-- Policies made by app.protect hold a dependency on app.can_view, so this
-- fails while a protected table exists. Roll back the migration that called
-- app.protect first.
drop function app.protect(regclass, name, name);
drop function app.can_view(text, text, text, date);
drop function app.is_platform_admin(text);
drop function app.reports_to(text, text, date);
