-- migrate:up

-- The practice rule catalog. Empty until the rules and their wording are
-- decided (docs/tickets.md, Practice findings). Severity is fixed per rule,
-- as the draft contract api.PracticeRule has it.
create table app.practice_rule (
  rule_id text primary key,
  name text not null,
  -- One sentence on what the rule detects, from metadata only.
  description text not null,
  -- One sentence on what to try instead.
  guidance text not null,
  severity text not null,
  constraint practice_rule_severity check (severity in ('info', 'warning', 'critical')),
  constraint practice_rule_name_present check (btrim(name) <> '')
);

-- engineer x rule x day (docs/data-model.md). Written by the job that
-- evaluates the rules, which a day rebuild replaces like the other rollups.
create table app.antipattern_finding (
  day date not null,
  engineer_id text not null,
  rule_id text not null references app.practice_rule (rule_id),
  findings bigint not null,
  constraint antipattern_finding_positive check (findings > 0),
  primary key (day, engineer_id, rule_id)
);
create index antipattern_finding_engineer_idx on app.antipattern_finding (engineer_id, day);

-- The catalog names no one, so the API reads it directly. Findings are per
-- engineer: the API reads them under the BE-2 access rule, like the other
-- rollups (20261217000000_protect_rollups.sql).
revoke all on app.practice_rule, app.antipattern_finding from fwcoach_app;
grant select on app.practice_rule to fwcoach_app, fwcoach_rollup;
grant select, insert, delete on app.antipattern_finding to fwcoach_rollup;
alter table app.antipattern_finding enable row level security;
alter table app.antipattern_finding force row level security;
create policy rollup_worker on app.antipattern_finding
  to fwcoach_rollup using (true) with check (true);
select app.protect('app.antipattern_finding', 'engineer_id', 'day');
grant select on app.antipattern_finding to fwcoach_app;

-- migrate:down
drop table app.antipattern_finding;
drop table app.practice_rule;
