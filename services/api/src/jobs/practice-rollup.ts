import { EventType, ToolFailureType } from '@fwcoach/contracts';
import type pg from 'pg';

/** The rules this job knows how to evaluate, as seeded in app.practice_rule. */
export const PracticeRuleId = {
  EmptySession: 'empty-session',
  LongSession: 'long-session',
  ToolFailures: 'tool-failures',
  UnlinkedSubagent: 'unlinked-subagent',
} as const;
export type PracticeRuleId = (typeof PracticeRuleId)[keyof typeof PracticeRuleId];

/** "Ended within a minute": shorter than this, start to end. */
const EMPTY_SESSION_SECONDS = 60;
/** "Past 200 tool calls": more than this many. */
export const LONG_SESSION_TOOL_CALLS = 200;
/** "Five or more times in a row". */
export const FAILURE_STREAK = 5;

// One finding per session (or per failure streak). Sessions are keyed the way
// session_activity_daily keys them: subagent events count toward their parent.
// Only the day's own events are read, so a session that crosses midnight is
// judged on each day's part, and one with no sessionEnd that day is never
// called empty. A failed tool call is still a tool call. A call the user cut
// short (is_interrupt) is not a failure, so it breaks a failure streak.
// A denied call (failure_type 'denied': the user or a permission policy said
// no) is not a failure either, so it breaks a streak too. It is also not a
// tool call: the tool never ran, so it does not move a session past the
// long-session limit, and a short session whose only calls were denied did
// no work and is still empty.
const insertFindings = `
  with events as (
    select engineer_id,
      coalesce(payload #>> '{ext,fwcoach,parent_session_id}', session_id) as session_id,
      case
        when event_type = $5 and payload #>> '{data,tool,failure_type}' = $13 then 'denied'
        when event_type = $5 and payload #>> '{data,tool,is_interrupt}' = 'true' then 'interrupt'
        else event_type
      end as event_type,
      occurred_at, msg_id, payload #>> '{data,tool,name}' as tool
    from app.event
    where occurred_at >= ($1::date::timestamp at time zone 'UTC')
      and occurred_at < (($1::date + 1)::timestamp at time zone 'UTC')
      and engineer_id is not null
      and event_type in ($2, $3, $4, $5)
  ), sessions as (
    select engineer_id, session_id,
      min(occurred_at) filter (where event_type = $2) as started,
      max(occurred_at) filter (where event_type = $3) as ended,
      count(*) filter (where event_type in ($4, $5, 'interrupt')) as tool_calls
    from events where session_id is not null
    group by engineer_id, session_id
  ), tool_events as (
    -- Gaps and islands: consecutive events with the same type and tool share
    -- the difference of the two row numbers.
    select engineer_id, session_id, event_type, tool,
      row_number() over (partition by engineer_id, session_id order by occurred_at, msg_id)
        - row_number() over (
            partition by engineer_id, session_id, event_type, tool order by occurred_at, msg_id
          ) as run
    from events
    where session_id is not null and event_type in ($4, $5, 'interrupt', 'denied')
  ), streaks as (
    select engineer_id from tool_events
    where event_type = $5 and tool is not null
    group by engineer_id, session_id, tool, run
    having count(*) >= $10::int
  ), found as (
    select engineer_id, $6::text as rule_id from sessions
    where tool_calls = 0 and started is not null and ended >= started
      and ended - started < make_interval(secs => $11::int)
    union all
    select engineer_id, $7::text from sessions where tool_calls > $12::int
    union all
    select engineer_id, $8::text from streaks
    union all
    select engineer_id, $9::text from app.session_activity_daily where day = $1 and is_orphan
  )
  insert into app.antipattern_finding (day, engineer_id, rule_id, findings)
  select $1::date, found.engineer_id, found.rule_id, count(*)
  from found join app.practice_rule rule using (rule_id)
  group by found.engineer_id, found.rule_id`;

/**
 * Evaluates the practice rules for one day and replaces its
 * antipattern_finding rows. Runs inside the rollup's transaction, after
 * session_activity_daily is rebuilt, so a rerun gives the same answer.
 * Marks the day evaluated, so practice health can tell a clean day from one
 * nothing checked. Rules not in app.practice_rule are skipped.
 */
export async function evaluatePractice(client: pg.PoolClient, day: string): Promise<number> {
  await client.query('delete from app.antipattern_finding where day = $1', [day]);
  const result = await client.query(insertFindings, [
    day,
    EventType.SessionStart,
    EventType.SessionEnd,
    EventType.PostToolUse,
    EventType.ToolFailed,
    PracticeRuleId.EmptySession,
    PracticeRuleId.LongSession,
    PracticeRuleId.ToolFailures,
    PracticeRuleId.UnlinkedSubagent,
    FAILURE_STREAK,
    EMPTY_SESSION_SECONDS,
    LONG_SESSION_TOOL_CALLS,
    ToolFailureType.Denied,
  ]);
  await client.query(
    'insert into app.practice_evaluated_day (day) values ($1) on conflict do nothing',
    [day],
  );
  return result.rowCount ?? 0;
}
