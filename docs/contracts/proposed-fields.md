# Proposed fields

Fields we need and the v2 pipeline does not carry. Owned by **AG-4**. Written
in the same shape as the Freshworks payload document so they can paste it
into theirs.

Until accepted, these travel under `ext.fwcoach` (the format reserves `ext`
for additions). Schema: `packages/contracts/src/proposed.ts`.

Status: **draft.** Not sent until AG-3 has added its rows below. AG-2 has.

## Summary

| Addition                                          | Where                                       | Why                                                                                             |
| ------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `kiro`, `cursor-agent`                            | new `source.ide` values                     | Two harnesses the pipeline cannot name today                                                    |
| `is_subagent`, `subagent_id`, `parent_session_id` | every event from inside a subagent run      | Subagent work rolls into its parent session but stays countable                                 |
| `credits`                                         | events from harnesses that bill in credits  | Kiro reports credits, not tokens, and we never convert one into the other                       |
| `token_usage` for Kiro turns                      | existing event type, `data.tokens` is empty | One event per completed turn, carrying credits                                                  |
| `edit`                                            | tool events for a file edit                 | Cursor records lines added and removed per edit. Counts only, never a path or a diff            |
| `skills`                                          | `inventory_snapshot`                        | The v2 inventory has counts only. Skill adoption needs to know which skills are installed       |
| `session_kind`                                    | every event from a background session       | Background work is told apart from work a person is watching (AG-2)                             |
| `denial`, `failure_type: denied`                  | `tool_failed`                               | A denied tool call is not an error (AG-2)                                                       |
| `api_provider`, `aborted_mid_stream`              | `token_usage`                               | Which API backend served a request, and streams that stopped early (AG-2)                       |
| Six event types                                   | new `event_type` values                     | API errors and retries, compactions, stop hooks, model fallbacks, turns, scheduled tasks (AG-2) |

A missing key means not measured, as in the payload document. We never send
`0` for a value the harness does not record.

## `source.ide`: new values

| Value          | Meaning                                  | Why                                             |
| -------------- | ---------------------------------------- | ----------------------------------------------- |
| `kiro`         | Amazon Kiro, IDE or CLI                  | Not covered today                               |
| `cursor-agent` | Cursor's command-line agent, not the IDE | Spec 6.2 reports IDE and agent as two harnesses |
| `fwcoach`      | The collector itself (AG-1)              | Its own events belong to no harness             |

Until accepted, Cursor Agent events go out with `source.ide: "cursor"` and the
real value in `ext.fwcoach.harness`. Kiro has no accepted value to fall back
to, and if the pipeline rejects an unknown `source.ide` those events are lost.
So the collector holds Kiro events in its local buffer, through
`FWCOACH_UPLOAD_IDES` (default `claude-code,cursor,fwcoach`), until Freshworks
answers question 3 below. Add `kiro` to that setting to send them. The holding
is done at upload time by the collector (AG-1, decided in #67): events with a
`source.ide` not in the setting stay buffered. The Kiro adapter emits
everything. The mock ingest accepts `kiro`, so development and the demo are
not blocked.

## Subagent link (every event emitted inside a subagent run)

| Key                 | Type    | Notes                                                                                                     |
| ------------------- | ------- | --------------------------------------------------------------------------------------------------------- |
| `is_subagent`       | boolean | `true` on events from inside a subagent run                                                               |
| `subagent_id`       | string  | Stable per run, so its events group together                                                              |
| `parent_session_id` | string  | The parent's session ID. Equals `session.session_id`. Left out on an orphan                               |
| `orphan`            | boolean | `true` when the parent session is missing. The run is its own session, never merged into a guessed parent |

`session.session_id` on these events is the parent's ID, so the work counts
toward the session the engineer started (ADR 0003). The collector also sends
`parent_session_id`, equal to `session.session_id`, and our rollups read it.
An orphan has no parent to name, so its `session.session_id` is its own and it
has no `parent_session_id`. Events outside a subagent run leave these keys out.

## `credits` (events from harnesses that bill in credits)

| Key        | Type     | Example                             | Notes                                      |
| ---------- | -------- | ----------------------------------- | ------------------------------------------ |
| `amount`   | number   | `0.0668`                            | As reported. Never converted to tokens.    |
| `unit`     | string   | `credit`                            | The harness's own unit                     |
| `source`   | string   | `kiro:messages.jsonl#usage_summary` | Where the number was read                  |
| `spent_at` | RFC 3339 | `2026-12-01T07:17:56.383Z`          | When it was consumed, not when it was read |

Where Kiro records it is in [docs/formats/kiro.md](../formats/kiro.md). Kiro
also bills a small `auxiliary` amount per session outside any turn. It goes
out on every turn as a `token_usage` with generation ID `auxiliary` and
`source: "kiro:messages.jsonl#creditSplit.auxiliary"`. The amount is a running
session value, so count only the newest one per session. Summing them counts
it once per turn.

## `edit` (tool events for a file edit)

| Key             | Type    | Example | Notes                                    |
| --------------- | ------- | ------- | ---------------------------------------- |
| `lines_added`   | integer | `12`    | As recorded by the harness for this edit |
| `lines_removed` | integer | `3`     | As recorded by the harness for this edit |

Sent on the `postToolUse` event of an edit tool call. Cursor is the only
harness that records it so far. Where it comes from is in
[docs/formats/cursor.md](../formats/cursor.md). The file path, the diff and
the file content are never sent. An edit with no recorded counts leaves the
block out.

## `skills` (on `inventory_snapshot`)

One entry per installed skill, rule or steering file for the event's harness,
de-duplicated by content hash, so a skill copied into five repos appears once.
Sent once a day and when the installed set changes.

| Key            | Type          | Example                | Notes                               |
| -------------- | ------------- | ---------------------- | ----------------------------------- |
| `id`           | string        | `acme-plugin:review`   | `<plugin>:<name>` for plugin skills |
| `name`         | string        | `review`               |                                     |
| `scope`        | string        | `user`                 | `user`, `workspace` or `plugin`     |
| `plugin`       | string / null | `acme-plugin`          | `null` outside a plugin             |
| `content_hash` | string        | 64 hex characters      | SHA-256 of the definition file      |
| `modified_at`  | RFC 3339      | `2026-11-20T10:00:00Z` | The file's modification time        |

Never a path, a description or file contents. `data.inventory` keeps the v2
counts unchanged.

`complete_skill_scopes` (optional, next to `skills`) lists the scopes whose
entries are the whole installed set, for example `["user", "plugin"]`. A skill
missing from a listed scope was removed. Missing from an unlisted scope means
not scanned, so the backend keeps the earlier install. The collector lists
`user` and `plugin` after a scan that succeeded, and none when the list was cut
at 500. It never lists `workspace`, because it scans only the configured
repos.

What leaves the device (ADR 0015, `FIELD_ALLOWLIST` in `packages/contracts`):

- L0 sends no `skills` list, only the `data.inventory` counts.
- L1 sends the list. An entry whose `id` is in the catalog goes out as it is.
  Any other entry goes out with `id` and `name` set to `custom` and `plugin`
  set to `null`. `scope`, `content_hash` and `modified_at` are sent either way.
- L1 sends `complete_skill_scopes`. L0 does not: with no list, it says nothing.
- `data.inventory.rules` counts go out for every scope, `workspace` included,
  at both levels. A count is not a name.

The backend leaves `custom` and `withheld` out of every skill table (BE-3,
`services/api/src/jobs/skill-rollup.ts`). One placeholder stands for many
different skills, so it is never reported as a skill.

## Full payload examples

All values are synthetic. Only `source`, `session`, `data` and `ext` differ
from events the pipeline already accepts.

### `token_usage` for a Kiro turn (credits, no tokens)

```json
{
  "schema": "fw.ai_builder.event",
  "schema_version": "2.0",
  "event_id": "00000000-0000-5000-8000-0000000000c1",
  "event_type": "token_usage",
  "occurred_at": "2026-12-01T07:17:56.383Z",
  "sent_at": "2026-12-01T07:20:02.118Z",
  "msg": "token_usage",
  "source": {
    "agent_version": "0.1.0",
    "hook_version": null,
    "ide": "kiro",
    "ide_version": "1.6.8",
    "surface": null
  },
  "device": {
    "device_id": "dev_SYNTHETIC0001",
    "machine_id": null,
    "os": "darwin",
    "os_version": "25.5.0"
  },
  "session": {
    "conversation_id": null,
    "prompt_id": "00000000-0000-4000-8000-0000000000a1",
    "session_id": "sess_00000000-0000-4000-8000-000000000001",
    "source": null
  },
  "model": { "id": null, "name": "auto", "resolved": null, "session": null },
  "repo": { "name": "example-repo" },
  "pdlc": { "active": false },
  "data": {
    "generation": {
      "id": "00000000-0000-4000-8000-0000000000a1",
      "status": "completed"
    },
    "tokens": {}
  },
  "ext": {
    "fwcoach": {
      "credits": {
        "amount": 0.0668,
        "unit": "credit",
        "source": "kiro:messages.jsonl#usage_summary",
        "spent_at": "2026-12-01T07:17:56.383Z"
      }
    }
  }
}
```

`data.tokens` is empty (`{}`) because Kiro does not record tokens. A consumer
that sums tokens must treat this event as "not measured", never as zero.

### `agent_invoked` from inside a subagent run

```json
{
  "schema": "fw.ai_builder.event",
  "schema_version": "2.0",
  "event_id": "00000000-0000-5000-8000-0000000000c2",
  "event_type": "agent_invoked",
  "occurred_at": "2026-12-01T07:19:40.000Z",
  "sent_at": "2026-12-01T07:20:02.118Z",
  "msg": "agent invoked: general-purpose",
  "source": {
    "agent_version": "0.1.0",
    "hook_version": 6,
    "ide": "claude-code",
    "ide_version": null,
    "surface": null
  },
  "device": {
    "device_id": "dev_SYNTHETIC0001",
    "machine_id": null,
    "os": "darwin",
    "os_version": "25.5.0"
  },
  "session": {
    "conversation_id": null,
    "prompt_id": "00000000-0000-4000-8000-0000000000a2",
    "session_id": "00000000-0000-4000-8000-000000000002",
    "source": null
  },
  "model": { "id": null, "name": null, "resolved": null, "session": null },
  "repo": { "name": "example-repo" },
  "pdlc": { "active": false },
  "data": {
    "artifact": { "name": "general-purpose", "resolved": false, "type": "agents" },
    "invocation": { "source": "tool" },
    "subagent": { "duration_ms": 4685, "model": null, "status": "completed", "tool_calls": 0 },
    "tool": { "name": "Agent" }
  },
  "ext": {
    "fwcoach": {
      "is_subagent": true,
      "subagent_id": "00000000-0000-4000-8000-0000000000d1"
    }
  }
}
```

### `sessionStart` from Cursor Agent

```json
{
  "schema": "fw.ai_builder.event",
  "schema_version": "2.0",
  "event_id": "00000000-0000-5000-8000-0000000000c3",
  "event_type": "sessionStart",
  "occurred_at": "2026-12-01T07:10:00.000Z",
  "sent_at": "2026-12-01T07:20:02.118Z",
  "msg": "session started",
  "source": {
    "agent_version": "0.1.0",
    "hook_version": null,
    "ide": "cursor",
    "ide_version": null,
    "surface": null
  },
  "device": {
    "device_id": "dev_SYNTHETIC0001",
    "machine_id": null,
    "os": "darwin",
    "os_version": "25.5.0"
  },
  "session": {
    "conversation_id": null,
    "prompt_id": null,
    "session_id": "00000000-0000-4000-8000-000000000003",
    "source": "startup"
  },
  "model": { "id": null, "name": null, "resolved": null, "session": null },
  "repo": { "name": "example-repo" },
  "pdlc": { "active": false },
  "data": {},
  "ext": { "fwcoach": { "harness": "cursor-agent" } }
}
```

## Questions for Freshworks

1. Is `token_usage` the right event for a Kiro turn that has credits and no
   tokens, or would you rather add a `credit_usage` event type?
2. Can `credits` move out of `ext` into `data` once accepted, or should it stay
   a top-level block next to `model`?
3. Will the pipeline reject `source.ide: "kiro"` today, or store it?
4. Does the pipeline accept a `token_usage` event without
   `data.generation.loop_count`? We leave it out when the harness does not
   record how many model requests a turn made (a Cursor bubble whose session
   record is gone, a Kiro turn with no request IDs), instead of sending `0`.
5. Will the pipeline accept the six new event types from AG-2, or reject them
   per record (as `partialSuccess`) until they are added? The collector sends
   them today.

## Additions from AG-2 and AG-3

AG-3: add any field the v2 payload does not carry in your own PR, in the same
format as the sections above, or say on the AG-4 ticket that you need none.
This doc stays a draft and goes to Freshworks once AG-3 has done one or the
other.

### AG-2: Claude Code transcript facts

Measurable facts Claude Code writes in its transcripts since 2.1.295 that no
v2 field holds. Where each comes from is in
[docs/formats/claude-code.md](../formats/claude-code.md). Free text, paths,
commands, IDs and the USD cost in `usageReport` (ADR 0005) are never sent.

#### `ext.fwcoach` additions

| Key                  | On            | Type    | Example           | Notes                                                                                                            |
| -------------------- | ------------- | ------- | ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `session_kind`       | every event   | string  | `background`      | Only value. Left out for an ordinary session                                                                     |
| `denial.kind`        | `tool_failed` | string  | `permission-rule` | `permission-rule`, `automode-blocked`, `user-rejected`, `automode-unavailable` or `cancelled`. Unknown: left out |
| `denial.before_run`  | `tool_failed` | boolean | `true`            | The denial came before the tool ran                                                                              |
| `api_provider`       | `token_usage` | string  | `customEndpoint`  | The harness's own name for the API backend. Left out when it says `unrecorded`                                   |
| `aborted_mid_stream` | `token_usage` | boolean | `true`            | The response stream was aborted before it finished                                                               |

A denied call also gets a new `data.tool.failure_type` value, `denied`, next to
`error`, `interrupt` and `other`.

#### New event types

`data` per type. Every key is optional and left out when not recorded.

| `event_type`           | `data`                                                                                                                                              | One per                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `api_error`            | `error.{status, type, category, stream_cut_cause}`, `retry.{attempt, max_attempts, delay_ms, source}`, `quota.{status, rate_limit_type, resets_at}` | Retry scheduled (with `retry`), or error shown to the user (without) |
| `context_compacted`    | `compaction.{trigger, pre_tokens, post_tokens, duration_ms}`                                                                                        | Compaction                                                           |
| `stop_hooks_ran`       | `hooks.{count, durations_ms[], error_count, prevented_continuation}`                                                                                | Turn end with stop hooks                                             |
| `model_fallback`       | `fallback.{refusal_category, original_model, fallback_model}`                                                                                       | Switch to another model after a refusal                              |
| `turn_completed`       | `turn.pending_background_agents`                                                                                                                    | Turn end                                                             |
| `scheduled_task_fired` | `scheduled_task.{cron_kind, task_kind, no_op_streak}`                                                                                               | Firing of a scheduled task                                           |

Example, a rate-limited request as the user saw it:

```json
{
  "event_type": "api_error",
  "data": {
    "error": { "status": 429, "type": "rate_limit_error", "category": "rate_limit" },
    "quota": {
      "status": "rejected",
      "rate_limit_type": "five_hour",
      "resets_at": "2027-01-15T08:00:00.000Z"
    }
  },
  "ext": { "fwcoach": { "session_kind": "background" } }
}
```

The envelope is as in the examples above. Full fixtures for each type are in
`packages/contracts/fixtures/v2/`.

## Sent

| Date | To  | Answer |
| ---- | --- | ------ |
|      |     |        |
