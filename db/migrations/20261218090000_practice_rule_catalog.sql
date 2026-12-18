-- migrate:up

-- The first practice rule catalog, approved by the lead. The spec names no
-- practice rules, and docs/tickets.md (Practice findings) left the catalog
-- open. These four start from the examples in apps/dashboard/src/mock/practice.ts,
-- kept to what the collector already records as metadata: session start and
-- end, tool calls, tool failures and the subagent orphan flag. Severity is
-- fixed per rule, as the contract api.PracticeRule has it. The rollup job
-- evaluates them (services/api/src/jobs/practice-rollup.ts).
insert into app.practice_rule (rule_id, name, description, guidance, severity) values
  ('empty-session', 'Empty sessions',
   'A session ended within a minute with no tool calls.',
   'Check whether the harness opens sessions nobody uses, for example on editor launch.',
   'info'),
  ('long-session', 'Very long sessions',
   'A session ran past 200 tool calls without a fresh start.',
   'Start a new session for each task so the context stays relevant.',
   'warning'),
  ('tool-failures', 'Repeated tool failures',
   'The same tool failed five or more times in a row in one session.',
   'Check the setup and permissions of that tool before retrying.',
   'critical'),
  ('unlinked-subagent', 'Subagent runs with no parent',
   'A subagent session could not be linked to the session that started it.',
   'Update the tool. Older versions do not record the link.',
   'info');

-- Days the rollup has evaluated the practice rules for. A day without a row
-- has no findings because nothing checked it, not because it was clean, so
-- practice health counts only these days. Written in the rollup's own
-- transaction, together with that day's antipattern_finding rows.
create table app.practice_evaluated_day (day date primary key);
revoke all on app.practice_evaluated_day from fwcoach_app;
grant select, insert on app.practice_evaluated_day to fwcoach_rollup;
grant select on app.practice_evaluated_day to fwcoach_app;

-- Days rolled up before the rules existed were never evaluated. Queue them,
-- so the next rollup run rebuilds and evaluates them.
insert into app.rollup_dirty_day (day)
select day from app.rollup_day
order by 1
on conflict (day) do nothing;

-- migrate:down
drop table app.practice_evaluated_day;
delete from app.antipattern_finding
where rule_id in ('empty-session', 'long-session', 'tool-failures', 'unlinked-subagent');
delete from app.practice_rule
where rule_id in ('empty-session', 'long-session', 'tool-failures', 'unlinked-subagent');
