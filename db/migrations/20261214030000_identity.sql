-- migrate:up

-- Who people are and who they report to (spec 7.4). Rows come from the
-- directory sync, never from a request.

-- For the exclusion constraint on manager_edge: gist needs an operator class
-- for text equality next to the date range overlap.
create extension if not exists btree_gist;

create table app.org_unit (
  id        text primary key,
  parent_id text references app.org_unit (id),
  name      text not null,
  check (parent_id is distinct from id)
);

comment on table app.org_unit is
  'Department tree. A directory export without department IDs uses the cost center here.';

create table app.engineer (
  employee_id   text primary key,
  -- The OIDC sub claim. Null until the directory provides it; work_email is
  -- the join key until then.
  sso_subject   text unique,
  work_email    text not null unique,
  display_name  text not null,
  department_id text not null references app.org_unit (id),
  departed_at   timestamptz
);

create index engineer_department_idx on app.engineer (department_id);

comment on table app.engineer is
  'One row per person in the directory. Written by the directory sync only.';

create table app.manager_edge (
  engineer_id text not null references app.engineer (employee_id),
  manager_id  text not null references app.engineer (employee_id),
  valid_from  date not null,
  -- Null means current. Exclusive: the edge holds for valid_from <= day < valid_to.
  valid_to    date,
  primary key (engineer_id, valid_from),
  check (engineer_id <> manager_id),
  check (valid_to is null or valid_to > valid_from),
  -- One manager per engineer per day. A reorg closes the old row and opens a
  -- new one, so history is never rewritten.
  constraint manager_edge_one_manager_per_day
    exclude using gist (engineer_id with =, daterange(valid_from, valid_to, '[)') with &&)
);

-- app.reports_to walks up by engineer_id (the primary key covers it). Roll-ups
-- and the manager role walk down by manager_id.
create index manager_edge_manager_idx on app.manager_edge (manager_id, valid_from);

comment on table app.manager_edge is
  'Effective-dated reporting lines. Access control reads this as of the date viewed.';

-- These three tables decide who can see whom, so the API role only reads
-- them. The directory sync connects as a role that may write.
revoke insert, update, delete, truncate
  on app.org_unit, app.engineer, app.manager_edge from fwcoach_app;

-- migrate:down

drop table app.manager_edge;
drop table app.engineer;
drop table app.org_unit;
-- btree_gist stays: another table may use it by now, and dropping an
-- extension that is in use fails the rollback.
