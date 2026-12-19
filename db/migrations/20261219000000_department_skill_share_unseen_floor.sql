-- migrate:up

-- app.department_skill_share applied its floors to the whole department. A
-- manager who can read all but one or two members could subtract the usage
-- they see from the share and learn what the others used. So the part of the
-- department the caller cannot see must itself meet the 5-person floor, or
-- be empty (an admin, or a manager over the whole department, learns nothing
-- new). The rule depends only on who reports to whom, never on usage, so
-- getting nothing back says nothing about what anyone used.

-- Only the owning role may drop the function, and the migration user holds
-- that role without inherit, so it drops it as that role. The API calls it
-- per request, and the transaction puts it back before anyone sees the gap.
set local role fwcoach_department_share;
-- squawk-ignore ban-drop-function
drop function app.department_skill_share(text, date, date);
reset role;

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
  ), unseen as (
    -- Members the caller cannot read on the first or last day of the range.
    select count(*) as size
      from members m
     where not (app.can_view(current_setting('app.engineer_id', true),
                             current_setting('app.roles', true), m.employee_id, from_day)
                and app.can_view(current_setting('app.engineer_id', true),
                                 current_setting('app.roles', true), m.employee_id, to_day - 1))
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
   cross join unseen
   where department.size >= 5
     and a.engineers >= 3
     and (unseen.size = 0 or unseen.size >= 5);
end
$$;

alter function app.department_skill_share(text, date, date) owner to fwcoach_department_share;
revoke execute on function app.department_skill_share(text, date, date) from public;
grant execute on function app.department_skill_share(text, date, date) to fwcoach_app;

comment on function app.department_skill_share(text, date, date) is
  'Share of subject''s department that used each skill in [from_day, to_day). Floors: 5 people, 3 users, and 0 or at least 5 people the caller cannot see. See docs/data-model.md.';

-- migrate:down

-- Only the owning role may drop the function, and the migration user holds
-- that role without inherit, so it drops it as that role.
set local role fwcoach_department_share;
drop function app.department_skill_share(text, date, date);
reset role;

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
