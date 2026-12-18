-- migrate:up

-- The department's share per skill, for "Worth trying" on the engineer page
-- (BE-3). Row-level security lets a manager read only their own subtree, so
-- a share over the whole department cannot be computed as the caller. This
-- function reads the department's rows and returns only the share per skill,
-- never an engineer, a count of one person or a row behind it.
--
-- It runs as fwcoach_department_share, a role that may read every
-- skill_usage_fact row and nothing else there. It is not run as the owner:
-- forced RLS holds the owner to the individual policy, and a superuser owner
-- would read past every policy, so either way the result would depend on who
-- ran the migration.
do $$
begin
  if not exists (select from pg_roles where rolname = 'fwcoach_department_share') then
    create role fwcoach_department_share nologin nosuperuser nobypassrls;
  end if;
end
$$;

-- The migration user must be able to hand the function to the role. Without
-- inherit, it gets none of the role's read access itself.
grant fwcoach_department_share to current_user with inherit false, set true;

grant usage on schema app to fwcoach_department_share;
-- manager_edge is for the access check, which runs as this role too.
grant select on app.skill_usage_fact, app.skill_dim, app.engineer, app.manager_edge
  to fwcoach_department_share;
create policy department_share on app.skill_usage_fact
  for select to fwcoach_department_share using (true);

-- Shares are suppressed below these floors, so a share never singles anyone
-- out: a department under 5 people returns nothing, and a skill used by
-- fewer than 3 of them is left out. They are in SQL, not config, so no
-- deployment can turn them off.
--
-- The caller must be allowed to view `subject` on the last day of the range,
-- the same rule as the engineer route. The check reads the caller from the
-- transaction, as RLS does, so the function cannot be pointed at another
-- department by passing someone else's ID.
create function app.department_skill_share(subject text, from_day date, to_day date)
returns table (skill_id text, name text, department_active_share float8)
language plpgsql stable security definer set search_path = pg_catalog, app as $$
begin
  if current_user <> 'fwcoach_department_share' then
    raise exception 'app.department_skill_share runs as %, not fwcoach_department_share.', current_user
      using hint = 'Restore its owner: see docs/runbooks/backup-restore.md.';
  end if;
  if to_day <= from_day then
    raise exception 'app.department_skill_share: empty range [%, %).', from_day, to_day;
  end if;
  if not app.can_view(current_setting('app.engineer_id', true), current_setting('app.roles', true),
                      subject, to_day - 1) then
    raise insufficient_privilege
      using message = 'The caller may not view this engineer for these dates.';
  end if;

  return query
  with members as (
    select peer.employee_id
      from app.engineer self
      join app.engineer peer on peer.department_id = self.department_id
     where self.employee_id = subject
       and (peer.departed_at is null
            or peer.departed_at >= from_day::timestamp at time zone 'UTC')
  ), department as (
    select count(*) as size from members
  ), active as (
    -- Per skill ID across harnesses, as skillsInstalled is keyed.
    select u.skill_id, count(distinct u.engineer_id) as engineers
      from app.skill_usage_fact u
      join members m on m.employee_id = u.engineer_id
     where u.day >= from_day and u.day < to_day and u.invocations > 0
     group by u.skill_id
  ), names as (
    select d.skill_id, min(d.name) as name from app.skill_dim d group by d.skill_id
  )
  select a.skill_id, n.name, a.engineers::float8 / department.size
    from active a
    join names n on n.skill_id = a.skill_id
   cross join department
   where department.size >= 5
     and a.engineers >= 3;
end
$$;

alter function app.department_skill_share(text, date, date) owner to fwcoach_department_share;
revoke execute on function app.department_skill_share(text, date, date) from public;
grant execute on function app.department_skill_share(text, date, date) to fwcoach_app;

comment on function app.department_skill_share(text, date, date) is
  'Share of subject''s department that used each skill in [from_day, to_day). Floors: 5 people, 3 users. See docs/data-model.md.';

-- migrate:down

drop function app.department_skill_share(text, date, date);
drop policy department_share on app.skill_usage_fact;
revoke select on app.skill_usage_fact, app.skill_dim, app.engineer, app.manager_edge
  from fwcoach_department_share;
revoke usage on schema app from fwcoach_department_share;
revoke fwcoach_department_share from current_user;
