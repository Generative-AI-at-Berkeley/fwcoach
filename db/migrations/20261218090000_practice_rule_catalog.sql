-- migrate:up

-- PROPOSED practice rule catalog. Do not merge before the lead approves the
-- rules and their wording. The spec names no practice rules, and
-- docs/tickets.md (Practice findings) leaves "which rules ship first, and who
-- signs off their wording" open. These four start from the invented examples
-- in apps/dashboard/src/mock/practice.ts, kept to what the collector already
-- records as metadata: session start and end, tool calls, tool failures and
-- the subagent orphan flag. Severity is fixed per rule, as the contract
-- api.PracticeRule has it. Nothing writes antipattern_finding yet, so every
-- rule counts zero until that job lands.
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

-- migrate:down
delete from app.practice_rule
where rule_id in ('empty-session', 'long-session', 'tool-failures', 'unlinked-subagent');
