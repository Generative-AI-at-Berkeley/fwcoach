# Claude Code format

- Versions observed: Claude Code 2.1.332 and 2.1.336 (CLI entrypoint), macOS 26 (darwin 25)
- Last verified: 2026-12-04 by the AG-2 owner, against two interactive sessions and two `claude -p` probe sessions run for this doc. One probe called a subagent, the Skill tool and a failing Read. The other ran a plugin skill as a slash command.
- Built and checked end to end on 2026-12-04: a fresh `claude -p` session with a subagent, a skill and tool calls went through `fwcoach run --dry-run` and into ingest-mock. All 304 events from the install passed the schemas, and a replay was stored as 304 duplicates.
- Re-checked after review on 2026-12-05, in process only (ingest-mock was not running): the adapter read 8 local transcripts into 598 events, all valid against the schemas. A second pass from the saved cursor produced none. The two repeated exit records each became one `sessionEnd`. Drift flagged only `user.queueSkipAttachments`.
- Field scan on 2026-12-18: every transcript on one install, 2.1.295 to 2.1.339, keys and value types only. It found the 10 record types and 109 fields under [Fields not read](#fields-not-read), now known to `drift.ts`.
- Drift on 2.1.353, 2026-12-22: the `call-started` record type and the `toolResultWriteKind` field on `user`. Both are now known to `drift.ts`. Neither is read.
- Not yet observed: a nested subagent (`spawnDepth` above 1), an orphan subagent in the wild, an IDE entrypoint. See [Unknown](#unknown).

Structure and field names only. Nothing here was copied from a real session.

## Where it stores things

`<claude>` is `~/.claude`. `<encoded cwd>` is the session's working directory
with each `/` replaced by `-`. The encoding is lossy, so the adapter never
decodes it. It reads `cwd` from the records instead.

| Path                                                                                     | What                             | Format                                    | Notes                                                                       |
| ---------------------------------------------------------------------------------------- | -------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------- |
| `<claude>/projects/<encoded cwd>/<sessionId>.jsonl`                                      | One session's transcript         | JSONL, one record per line                | Append only. The adapter's main source. File name is the session UUID.      |
| `<claude>/projects/<encoded cwd>/<sessionId>/subagents/agent-<agentId>.jsonl`            | One subagent run                 | JSONL, same record shapes                 | `agentId` is a short hex string.                                            |
| `<claude>/projects/<encoded cwd>/<sessionId>/subagents/agent-<agentId>.meta.json`        | Subagent metadata                | JSON                                      | `agentType`, `toolUseId`, `finished`, `spawnDepth`, `model`, `description`. |
| `<claude>/projects/<encoded cwd>/memory/`                                                | Auto memory                      | Markdown                                  | Content. Never read.                                                        |
| `<claude>/sessions/<pid>.json`                                                           | Live process registry            | JSON                                      | Not needed.                                                                 |
| `<claude>/history.jsonl`                                                                 | Prompt history across projects   | JSONL                                     | Prompt text. Never read.                                                    |
| `<claude>/settings.json`                                                                 | User settings                    | JSON                                      | Only `theme` on this install. `enabledPlugins` when plugins are on.         |
| `<claude>/skills/<name>/SKILL.md`                                                        | User skills                      | Markdown with front matter                | Empty on this install apart from `synced/`.                                 |
| `<claude>/skills/synced/<bucket>/<name>/`                                                | Skills synced from claude.ai     | Directory per skill, plus `manifest.json` | Their IDs are `<plugin>:<skill>` in invocations.                            |
| `<repo>/.claude/skills/<name>/SKILL.md`                                                  | Project skills                   | Markdown with front matter                | Documented by Claude Code. Not present in the test repo.                    |
| `<claude>/plugins/marketplaces/<marketplace>/plugins/<plugin>/{skills,commands,agents}/` | A marketplace's plugin catalogue | Directories                               | A clone of the catalogue. Present here does not mean installed.             |
| `<claude>/plugins/known_marketplaces.json`, `store/`, `plugin-directory-cache-v2.json`   | Plugin bookkeeping               | JSON                                      | AG-4 owns reading these for the inventory.                                  |

## Record types

Every line is a JSON object with a `type`. Types seen, with what the adapter
does with each:

| `type`                                                                          | Read? | What it is                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user`                                                                          | Yes   | A prompt (string `message.content`) or tool results (array of `tool_result` blocks).                                                                                                                                    |
| `assistant`                                                                     | Yes   | One content block of one API response. See [Tokens](#tokens-and-credits).                                                                                                                                               |
| `system`                                                                        | Yes   | `subtype` `api_error`, `compact_boundary`, `stop_hook_summary`, `model_refusal_fallback`, `turn_duration` and `scheduled_task_fire` are mapped. See [System records](#system-records). Other subtypes are counted only. |
| `cost-state`                                                                    | Yes   | A process exit record: per-model usage totals for one Claude Code process. See [Sessions](#sessions-and-subagents).                                                                                                     |
| `attachment`                                                                    | No    | Context injected into the conversation (`attachment.type` has 20 values seen). Holds prompts, paths and tool schemas.                                                                                                   |
| `api-request`, `api-request-blob`, `api-request-shape`                          | No    | Request bookkeeping. Holds system prompts and tool inputs.                                                                                                                                                              |
| `mode`, `permission-mode`, `session-owner`, `atis-latch`                        | No    | Session settings and account IDs.                                                                                                                                                                                       |
| `last-prompt`, `ai-title`                                                       | No    | Prompt text and a generated title.                                                                                                                                                                                      |
| `file-history-snapshot`, `file-history-delta`                                   | No    | Edit backups. Paths.                                                                                                                                                                                                    |
| `data-flow-records`, `tools-used`, `pr-link`, `queue-operation`, `derived-from` | No    | Bookkeeping. `pr-link` names a repository.                                                                                                                                                                              |
| `agent-name`, `custom-title`                                                    | No    | A name or title for the session. Free text.                                                                                                                                                                             |
| `api-request-route`                                                             | Yes   | `provider` and `credential` (strings): which backend and credential served requests. Only `provider` is read. See [System records](#system-records).                                                                    |
| `continued-in`, `fork-context-ref`                                              | No    | Links to another session: `continuedInSessionId`, or `parentSessionId`, `parentLastUuid` and `contextLength` (number) for a forked subagent.                                                                            |
| `data-flow-incomplete`                                                          | No    | `codes` (number array), `v`, optional `agentId`.                                                                                                                                                                        |
| `isolation-latch`                                                               | No    | `side` (string).                                                                                                                                                                                                        |
| `frame-link`, `artifact-comment-monitor`, `artifact-autoreact-ledger`           | No    | Artifact bookkeeping: counts, titles, URLs, paths and account IDs.                                                                                                                                                      |
| `call-started`                                                                  | No    | A tool call starting, seen on 2.1.353: `sessionId`, `timestamp`, `toolUseId`, `name`, `input` (the tool input), `promptUuid`, `lastRowUuid`. No `version`. Tool calls already come from `tool_use` blocks, so not read. |

Not every type appears in every file: `cost-state` is missing from a session
still running, and `system` appeared in one of four files. Anything not in
this table is counted as drift (`drift.ts`):

- A record type that is not a short identifier (`^[a-z][\w-]{0,63}$`) is
  counted as `record:(other)`, and a field key that is not one as
  `field:<scope>.(other)`. A corrupt line can put any text in either, and
  drift names go to the log, so a transcript value is never a name.
- Up to 200 names are kept. Sightings past that are counted in
  `namesDropped` and still in the totals.
- Every count is cumulative since the adapter started and only grows. Each
  `daemon_heartbeat` carries the counts since the previous one in
  `data.drift`, per harness. Names are not sent.

## Fields we read

Only these. Everything else in a record is left alone.

| Field (source)                                                                                                                    | Maps to                                                      | Always present?                                              | Notes                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionId`                                                                                                                       | `session.session_id`                                         | On every record that has a `uuid`                            | Equal to the file name for the parent. The parent's ID inside a subagent file.                                                                                                                                                                                                                           |
| `uuid`                                                                                                                            | `sourceKey`                                                  | On `user`, `assistant`, `system`, `attachment`               | Unique per record. Not every event keys on it: see [Event identity](#event-identity).                                                                                                                                                                                                                    |
| `timestamp`                                                                                                                       | `occurred_at`                                                | On the same records                                          | RFC 3339 UTC. `cost-state` has none.                                                                                                                                                                                                                                                                     |
| `version`                                                                                                                         | `source.ide_version`                                         | On the same records                                          | One value per file in every file we saw. Read per record anyway, since a resumed session could run under a newer CLI.                                                                                                                                                                                    |
| `cwd`                                                                                                                             | `repo.name`                                                  | On the same records                                          | Basename only. The full path never leaves the machine.                                                                                                                                                                                                                                                   |
| `promptId`                                                                                                                        | `session.prompt_id`                                          | On `user` records                                            | Groups the records of one user turn.                                                                                                                                                                                                                                                                     |
| `isSidechain`, `agentId`                                                                                                          | subagent link                                                | Subagent files                                               | `true` and the file's `agentId` on every record of a subagent file.                                                                                                                                                                                                                                      |
| `message.id`, `requestId`                                                                                                         | `token_usage` `generation.id`                                | On `assistant`                                               | One API response spans several records. `token_usage` keys on `message.id`, not `uuid`. See below.                                                                                                                                                                                                       |
| `message.usage.iterations`                                                                                                        | `token_usage` `loop_count`                                   | On `assistant` with `usage`                                  | An array with one usage object per server-side iteration. `loop_count` is its length. Length 1 on every local record checked (539 entries).                                                                                                                                                              |
| `message.model`                                                                                                                   | `model.name`                                                 | On `assistant`                                               |                                                                                                                                                                                                                                                                                                          |
| `message.usage.*`                                                                                                                 | `token_usage` `tokens`                                       | On `assistant`                                               | See [Tokens](#tokens-and-credits).                                                                                                                                                                                                                                                                       |
| `message.content[].type`, `.id`, `.name`                                                                                          | tool call                                                    | On `tool_use` blocks                                         | Name only. `input` holds commands, paths and file contents. Never read, except below.                                                                                                                                                                                                                    |
| `message.content[].tool_use_id`, `.is_error`                                                                                      | tool result, `tool_failed`                                   | On `tool_result` blocks                                      | `is_error: true` is the only failure signal, for every tool. Never read `content`. See [Tool failures](#tool-failures).                                                                                                                                                                                  |
| `interruptedBySendNow`                                                                                                            | `tool_failed` `is_interrupt`                                 | Results the user cut short, since 2.1.328                    | `true` on the `user` record of a failed result. Any tool. Read only when `true`.                                                                                                                                                                                                                         |
| `toolDenialKind`, `toolDenialBeforeRun`                                                                                           | `tool_failed` `failure_type: "denied"`, `ext.fwcoach.denial` | Denied tool results, seen 2.1.295 to 2.1.339                 | See [Tool failures](#tool-failures).                                                                                                                                                                                                                                                                     |
| `sessionKind`                                                                                                                     | `ext.fwcoach.session_kind`                                   | Records of a background session                              | `bg` becomes `background`. Any other value is left out. On every event made from that record.                                                                                                                                                                                                            |
| `isAbortedMidStream`                                                                                                              | `token_usage` `ext.fwcoach.aborted_mid_stream`               | Some `assistant` records                                     | Read from the first record of a response, like the usage.                                                                                                                                                                                                                                                |
| `isApiErrorMessage`, `apiErrorStatus`, `apiErrorType`, `error`, `streamCutCause`, `quotaLimits.{status, rateLimitType, resetsAt}` | `api_error`                                                  | `<synthetic>` `assistant` records written after an API error | See [System records](#system-records).                                                                                                                                                                                                                                                                   |
| `toolUseResult.interrupted`                                                                                                       | `tool_failed` `is_interrupt`                                 | Bash results that did not fail                               | A boolean only when `toolUseResult` is an object. On a failure it is a string, so this is missing exactly there.                                                                                                                                                                                         |
| `toolUseResult.commandName`, `.success`                                                                                           | skill invocation                                             | Skill results                                                | `commandName` equals the skill ID the model passed.                                                                                                                                                                                                                                                      |
| `toolUseResult.agentId`, `.status`, `.isAsync`                                                                                    | `agent_invoked`                                              | Agent results                                                | Links to the subagent file. No token totals in 2.1.336.                                                                                                                                                                                                                                                  |
| `toolUseResult.resolvedModel`                                                                                                     | `agent_invoked` `subagent.model`                             | Agent results that ran in the foreground                     | The model the subagent ran on. `null` when missing. Not sent for a background (`isAsync`) run.                                                                                                                                                                                                           |
| `<command-name>` tag                                                                                                              | `command_invoked`                                            | Typed slash commands                                         | Only when a string prompt starts with `<command-message>` or `<command-name>` and is not `isMeta`. Only the tag's value, never `<command-args>`. The value must be `[\w.:-]{1,200}` after an optional `/`. Anything else (a path, free text) is skipped and counted in a warning that never includes it. |
| `cost-state.startTime`, `totalDuration`                                                                                           | `sessionEnd`                                                 | Once or more per process exit                                | `startTime` is epoch ms and names the process. See [Sessions](#sessions-and-subagents).                                                                                                                                                                                                                  |
| `cost-state.modelUsage`                                                                                                           | reconciliation only                                          | Once or more per process exit                                | Test check only. Never sent.                                                                                                                                                                                                                                                                             |
| `agentType` in `.meta.json`                                                                                                       | `agent_invoked` artifact name                                | Subagent runs                                                | `general-purpose` seen. Read here so the Agent tool's input is never touched.                                                                                                                                                                                                                            |

Never read: `message.content[].text`, `.thinking`, `.signature`, `.input`
(other than the Skill ID, which the result repeats), `tool_result.content`,
`toolUseResult` strings, `stdout`, `stderr`, `bashEditDiff`, `filePath`,
`gitBranch`, `wireToolInputs`, `wireIngestContext`, `serverClassifierContext`,
`permissionDecision`, `lastPrompt`, `aiTitle`, any `attachment`, any
`api-request*`, `session-owner` account IDs and `pr-link`.

## Fields not read

Fields first seen between 2.1.295 and 2.1.353, on the record types the
adapter reads. Only key names and value types were collected. `drift.ts`
knows all of them, so none is counted as drift. The meaning column says
only what the key and type make evident. Some are now read, and
[Fields we read](#fields-we-read) and [System records](#system-records) say
exactly which. The rest are free text, paths, commands, IDs, a USD cost
(ADR 0005), or facts the contract has no use for yet.

**On `user`, `assistant` and `system`**

| Field         | Type   | Meaning                                                                          |
| ------------- | ------ | -------------------------------------------------------------------------------- |
| `slug`        | string | A short generated name for the session. Free text.                               |
| `sessionKind` | string | Kind of session. Only `bg` (background) seen.                                    |
| `forkedFrom`  | object | `{sessionId, messageUuid}`: the session and record this one was forked from.     |
| `toolLimits`  | object | `{tools: string[]}` or `{disallowedTools: string[]}`: tool names allowed or not. |

**On `user`**: queued and scheduled prompts

| Field                    | Type   | Meaning                                               |
| ------------------------ | ------ | ----------------------------------------------------- |
| `queuePriority`          | string | Priority of a queued prompt. Only `later` seen.       |
| `queueSkipAttachments`   | bool   | The queued prompt was sent without attachments.       |
| `queueSkipSlashCommands` | bool   | The queued prompt was not parsed for slash commands.  |
| `queueTranscriptOnly`    | bool   | The queued prompt was written to the transcript only. |
| `scheduledFireId`        | string | ID of one firing of a scheduled task.                 |
| `scheduledTaskId`        | string | ID of the scheduled task that sent the prompt.        |
| `wakeupSource`           | string | What woke the session. Only `loop_wakeup` seen.       |
| `wakeupText`             | string | Text sent on wakeup. Free text.                       |

**On `user`**: prompt bookkeeping

| Field                       | Type         | Meaning                                                               |
| --------------------------- | ------------ | --------------------------------------------------------------------- |
| `brief`                     | string       | Not evident. Free text.                                               |
| `classifierBoundary`        | bool         | Not evident.                                                          |
| `holdsPersonsWords`         | bool         | The record holds text a person wrote.                                 |
| `hookText`, `hookTextLead`  | bool, string | The prompt came from a hook, and its leading text. Free text.         |
| `imagePasteIds`             | number array | IDs of pasted images.                                                 |
| `interruptedByCancel`       | bool         | The prompt interrupted a turn by cancelling it. Seen on text prompts. |
| `interruptedMessageId`      | string       | ID of the message the prompt interrupted.                             |
| `isCompactSummary`          | bool         | The record is the summary written by a compaction.                    |
| `isVisibleInTranscriptOnly` | bool         | Shown in the transcript view, not sent to the model.                  |
| `joinedNoticeLengths`       | number array | Lengths of notices joined into the prompt.                            |
| `joinedNoticeOwn`           | bool array   | Per joined notice, whether this session wrote it.                     |
| `joinedNoticeRunIds`        | string array | Per joined notice, a run ID.                                          |
| `noCommandRan`              | bool         | A typed command did not run.                                          |
| `ownNote`                   | bool         | Not evident.                                                          |
| `refusedMessageId`          | string       | ID of a reply the model refused.                                      |
| `resultEndsInWaitingNote`   | bool         | Not evident.                                                          |
| `retractedMessageUuids`     | string array | Records withdrawn from the conversation.                              |
| `summarizedTurnPromptUuids` | string array | Prompt IDs of the turns a summary covers.                             |
| `textAuthors`               | object array | `{author, block, from, to, sum}`: who wrote which span of the text.   |
| `turnAttributionKey`        | string       | Not evident.                                                          |
| `userFeedback`              | string       | Feedback text. Free text.                                             |

**On `user`**: tool results

| Field                  | Type   | Meaning                                                                                                                          |
| ---------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `interruptedBySendNow` | bool   | The user cut the tool short by sending a message. Read: see [Tool failures](#tool-failures).                                     |
| `toolDenialKind`       | string | Why a tool call was denied. `permission-rule`, `automode-blocked`, `user-rejected`, `automode-unavailable` and `cancelled` seen. |
| `toolDenialBeforeRun`  | bool   | The denial came before the tool ran.                                                                                             |
| `toolResultRemedy`     | object | `{kind, ...}`: a suggested next step after a failure. Its other keys vary by kind.                                               |
| `toolCallEnded`        | string | Why a tool call ended early. Only `target_unavailable` seen.                                                                     |
| `toolEndsTurn`         | bool   | The result ends the turn.                                                                                                        |
| `sandboxViolations`    | array  | Sandbox violations of a failed call. Empty in every sighting.                                                                    |
| `executedInput`        | object | `{sources: string[]}`. The strings may be tool input. Never read.                                                                |
| `mcpCallNotReadOnly`   | string | Why an MCP call was treated as not read only. Only `no_hint` seen.                                                               |
| `mcpMeta`              | object | The MCP server's `_meta` or `structuredContent`. Tool output. Never read.                                                        |
| `toolResultWriteKind`  | string | Seen on 2.1.353 on a Write result. Only `create` seen. The contract has no field for it, so not read.                            |

**On `assistant`**

| Field                                        | Type         | Meaning                                                                  |
| -------------------------------------------- | ------------ | ------------------------------------------------------------------------ |
| `attributionMcpServer`, `attributionMcpTool` | string       | The MCP server and tool the response is attributed to.                   |
| `namesPlanFile`                              | string       | A plan file the response names. A path. Never read.                      |
| `requestSessionId`                           | string       | The session the API request was sent for.                                |
| `supersedesUuids`                            | string array | Records this one replaces.                                               |
| `isApiErrorMessage`                          | bool         | The record is a `<synthetic>` reply written after an API error.          |
| `error`                                      | string       | Error class, for example `rate_limit` or `server_error`.                 |
| `apiError`, `apiErrorType`                   | string       | API error code and type, for example `rate_limit_error`.                 |
| `apiErrorStatus`                             | number       | HTTP status of the failed request.                                       |
| `apiErrorParams`                             | object       | Display lines and a `rate_limit_info` object like `quotaLimits`.         |
| `quotaLimits`                                | object       | `{status, rateLimitType, resetsAt, isUsingOverage, overageStatus, ...}`. |
| `failedResponseHadNoToolCall`                | bool         | The failed response contained no tool call.                              |
| `isAbortedMidStream`, `truncatedAfterOutput` | bool         | The response stream stopped early, or was cut after some output.         |
| `streamCutCause`                             | string       | Why the stream stopped, for example `watchdog`.                          |

**On `system`**, by `subtype`. Several subtypes also add `level`
(`info`, `notice`, `suggestion`, `warning`, `error`).

| `subtype`                | Field                                                                        | Type                         | Meaning                                                                                             |
| ------------------------ | ---------------------------------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `turn_duration`          | `pendingBackgroundAgentCount`                                                | number                       | Background agents still running when the turn ended.                                                |
| `stop_hook_summary`      | `hookCount`                                                                  | number                       | Stop hooks that ran.                                                                                |
| `stop_hook_summary`      | `hookInfos`                                                                  | object array                 | `{command, durationMs?}` per hook. `command` is a command line. Never read.                         |
| `stop_hook_summary`      | `hookErrors`, `hookAdditionalContext`                                        | string array                 | Hook error text and context the hooks added. Free text.                                             |
| `stop_hook_summary`      | `failedHookErrorIndexes`                                                     | number array                 | Indexes into `hookErrors` of hooks that failed.                                                     |
| `stop_hook_summary`      | `hasOutput`, `preventedContinuation`                                         | bool                         | A hook wrote output, or stopped the turn from continuing.                                           |
| `stop_hook_summary`      | `stopReason`, `toolUseID`                                                    | string                       | Why the turn stopped (free text), and the tool call it followed.                                    |
| `api_error`              | `error`                                                                      | object                       | `{status?, message, formatted, isNetworkDown, connection, ...}`. Error text. Only `status` is read. |
| `api_error`              | `retryAttempt`, `maxRetries`, `retryInMs`                                    | number                       | Which retry this is, the limit, and the wait before it.                                             |
| `api_error`              | `source`                                                                     | string                       | `request_retry` or `connection_retry`.                                                              |
| `compact_boundary`       | `compactMetadata`                                                            | object                       | `{trigger, preTokens, postTokens, durationMs, ...}` plus record IDs and tool names.                 |
| `compact_boundary`       | `logicalParentUuid`                                                          | string                       | The record the conversation continues from across the compaction.                                   |
| `scheduled_task_fire`    | `cron`, `cronKind`, `taskId`, `taskKind`                                     | string                       | The schedule, its kind (`loop` seen) and the task.                                                  |
| `scheduled_task_fire`    | `prompt`                                                                     | string                       | The scheduled prompt. Free text.                                                                    |
| `scheduled_task_fire`    | `noOpStreak`, `streakStartedAt`, `foldedUuids`                               | number, string, string array | Consecutive firings that did nothing, since when, and the records folded into this one.             |
| `model_refusal_fallback` | `apiRefusalCategory`, `apiRefusalExplanation`, `apiRefusalCyberVerification` | string, string, object       | Why the model refused. The explanation is free text.                                                |
| `model_refusal_fallback` | `originalModel`, `fallbackModel`                                             | string                       | The model that refused and the one used instead.                                                    |
| `model_refusal_fallback` | `direction`, `scope`, `trigger`                                              | string                       | `retry`, `session` and `refusal` seen.                                                              |
| `model_refusal_fallback` | `requestId`, `refusedUserMessageUuid`, `retractedMessageUuids`               | string, string, string array | The refused request, the prompt it answered, and records withdrawn.                                 |
| `informational`          | `tag`                                                                        | string                       | Kind of notice. Only `compacted_while_away` seen.                                                   |
| `local_command`          | `commandRun`                                                                 | object                       | `{command, args}` of a local slash command. Free text. Never read.                                  |
| `local_command`          | `contextUsage`                                                               | object                       | Context window use by category, tool, skill and memory file. Holds paths. Never read.               |
| `local_command`          | `usageReport`                                                                | object                       | Rate limits and session totals, including a cost in USD. Never read (ADR 0005).                     |

## Sessions and subagents

A session is one `<sessionId>.jsonl`. There is no start record. The first
record with a `timestamp` is the start. `claude --resume` appends to the same
file, so one session can contain several process lifetimes.

`cost-state` is a process exit record, not a session end. Each Claude Code
process writes one when it exits, with `startTime` (epoch ms, when that
process started) and `totalDuration` (ms). It has no `uuid` and no
`timestamp`. In 2 of the 5 local files that had one, the same process wrote
it twice, with the same `startTime` and identical totals. How `sessionEnd`
is derived from it:

- One `sessionEnd` per distinct `startTime`, keyed on it, so a process that
  writes its exit record twice still makes one event.
- `occurred_at` is the timestamp of the last record before it.
- `session_summary.duration_s` is that process's `totalDuration` / 1000.
  Nothing else in `session_summary` has a source, so it is left out.
- A resumed session therefore has one `sessionEnd` per process, each covering
  only that process. The latest one is the session's end. Sum `duration_s`
  across them for the session's length.
- A non-orphan subagent file never starts or ends a session.

A subagent run is a separate file under `<sessionId>/subagents/`. The link to
the parent is explicit, with three independent signals that agreed in the probe:

1. The folder it sits in is named after the parent session.
2. Every record in it carries the parent's `sessionId`, `isSidechain: true`
   and its own `agentId`, which matches the file name.
3. `meta.json` `toolUseId` is the `id` of the parent's `Agent` tool call, and
   the parent's tool result has `toolUseResult.agentId`.

The subagent's records start a new `parentUuid` chain (the first is `null`)
and share no `uuid` with the parent.

An orphan is a subagent file whose parent `<sessionId>.jsonl` is missing.
Claude Code deletes old transcripts (`cleanupPeriodDays`), and we have not
confirmed it deletes the `subagents/` folder with them. Per ADR 0003 an
orphan becomes its own session, flagged, never merged into a guessed parent.

## Tool failures

Checked against every tool result in the local transcripts (2.1.332 and
2.1.336, about 180 results, 3 failures on `Bash`, `Read` and `Write`):

- Every failure had `is_error: true` on the `tool_result` block and a string
  `toolUseResult` (the error text). No failure had a structured reason.
- `toolUseResult.interrupted` exists only on `Bash` results, as a boolean,
  and only when the result is an object. All 141 seen were `false`. On a
  failure `toolUseResult` is a string, so the field is missing exactly where
  it would matter. Non-Bash tools have no interrupt field at all.

Since 2.1.328 a failed result the user cut short by sending a message
carries `interruptedBySendNow: true` on its `user` record, for any tool. Seen
once, with `is_error: true` and a string `toolUseResult`. A denied tool has
`toolDenialKind` instead, which is not an interrupt. `toolDenialBeforeRun`
says whether the denial came before the tool ran. In a local scan the kinds
were `permission-rule`, `automode-blocked`, `user-rejected`,
`automode-unavailable` and `cancelled`.

So the adapter emits `tool_failed` when `is_error` is `true`, when a Bash
result has `interrupted: true`, or when the record has `toolDenialKind`, and
fills these fields only from the fields below:

| Field                           | Source                                                                                                                                                                  | When there is none |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `is_interrupt`                  | `true` when `interruptedBySendNow` is `true`. Otherwise `toolUseResult.interrupted`, when `toolUseResult` is an object and it is a boolean                              | Left out           |
| `failure_type`                  | `"denied"` when `toolDenialKind` is a string. Otherwise `"interrupt"` when `is_interrupt` is `true`. Claude Code records no other kind as a field the contract can hold | Left out           |
| `ext.fwcoach.denial.kind`       | `toolDenialKind`, when it is one of the five kinds above. A new kind is left out, and the call is still `denied`                                                        | Left out           |
| `ext.fwcoach.denial.before_run` | `toolDenialBeforeRun`, when it is a boolean                                                                                                                             | Left out           |

Neither is ever defaulted to `false` or `"error"`. The error text would say
more, but it can hold commands, paths and file contents, so it is never read.

## Event identity

The `sourceKey` is what `eventId()` hashes, so it decides what counts as one
event. It always starts with the file's scope (the session ID, plus the
`agentId` for a subagent file).

| Event                                               | Keyed on                                                      | Why                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `token_usage`                                       | `message.id` (`requestId` if missing)                         | One response is several records with the same usage. Keying per `uuid` would double count. |
| `sessionEnd`                                        | `cost-state` `startTime`                                      | No `uuid`. One process can write its exit record twice.                                    |
| Tool results (`tool_failed`, `postToolUse`, others) | The `user` record's `uuid` and the block's index in `content` | One record can carry several results.                                                      |
| Everything else                                     | The record's `uuid`                                           |                                                                                            |

A record that should have a `uuid` and does not falls back to its line
number, which shifts if the file is replaced. The adapter restarts a replaced
file from the top (see [Safe reading](#safe-reading)).

## Tokens and credits

Claude Code reports tokens. No credits.

- **Per request, not cumulative.** Each `assistant` record's `message.usage`
  covers one API request. Summing them per model reproduced `cost-state`
  exactly in the probe session.
- **One request spans several records.** Claude Code writes one `assistant`
  record per content block (thinking, text, each tool call). Every record of
  the same response has the same `message.id`, `requestId` and an identical
  `usage`. Count each `message.id` once. Summing records counted each
  response about twice in our sessions.
- **Classes**: `input_tokens`, `output_tokens`, `cache_read_input_tokens`,
  `cache_creation_input_tokens`. `cache_creation` splits cache writes into
  `ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens`.
  `output_tokens_details.thinking_tokens` is part of `output_tokens`.
  `server_tool_use` counts web searches and fetches, not tokens.
- **No total field.** We do not compute one either.
- **`token_usage` fields**: `generation.id` is `message.id`.
  `generation.loop_count` is the length of `usage.iterations`, an array with
  one usage object (`input_tokens`, `output_tokens`, the two cache classes and
  `type: "message"`) per server-side iteration. It had length 1 on all 539
  entries in the local transcripts. Without the array, the record was one
  request, so `loop_count` is 1. `generation.status` is `completed` when the
  record reports at least one token class and `no-data` when it reports none.
  A missing class is left out of `tokens`, never zero.
- **`<synthetic>` replies.** Claude Code writes an `assistant` record with
  `message.model` `<synthetic>` and zeroed `usage` for a reply it made up
  locally, for example after an API error. No request was sent, so it makes
  no `token_usage`. None appeared in the local transcripts. The fixture
  `missing-usage` has one.
- **Parent totals exclude subagents.** The subagent's usage is only in its own
  file. In the probe, `cost-state` equalled parent plus subagent on all four
  classes, to the token.
- **`cost-state` is Claude Code's own usage report**, written when the
  process exits, usually as the last record: `modelUsage.<model>.{inputTokens,
outputTokens, cacheReadInputTokens, cacheCreationInputTokens,
costUSD}`, plus `totalDuration` in ms. It covers the whole process: parent,
  subagents, and side requests that appear in no transcript (a Haiku request
  showed up in one session with no Haiku record). In one interactive session
  it exceeded the transcript sums by about 24% on cache reads. It is a useful
  check only when a session made no side requests, which is why the
  reconciliation also uses a hand-checked fixture. We never send `costUSD`
  (ADR 0005: cost comes from the price book).

## Skills

- **Installed**: user skills in `<claude>/skills/`, synced skills in
  `<claude>/skills/synced/`, project skills in `<repo>/.claude/skills/`, and
  plugin skills inside each installed plugin's `skills/` folder. AG-4 owns the
  inventory. At L1 a skill whose ID is not in the catalog goes out as
  `custom`, and at L0 no skill list is sent
  ([proposed fields](../contracts/proposed-fields.md#skills-on-inventory_snapshot)).
- **Invoked by the model**: an `assistant` `tool_use` block with `name:
"Skill"`, then a tool result whose `toolUseResult` is `{commandName,
success}`. `commandName` is the skill ID, `<plugin>:<skill>` for a plugin
  skill (for example `acme-plugin:review`) and the bare name for a
  user skill. It is whatever the model passed, so a failed call can hold free
  text or a path. Only `^[\w.-]{1,128}(:[\w.-]{1,128})?$` is sent. Anything
  else goes out as `unknown` with no `plugin`, and is counted in a warning
  that never includes it.
- **Typed by the user** as a slash command: a `user` record whose string
  content starts with `<command-message>` and has
  `<command-name>/<plugin>:<skill></command-name>`. Built-in commands use the
  same tags without a plugin prefix.
- The `skill_listing` attachment lists the available skills. It is not read.

## Invocations

How `artifact.resolved` and `invocation.source` are filled on
`command_invoked` and `agent_invoked`:

| Event                                | `invocation.source` | `artifact.resolved`                                                             |
| ------------------------------------ | ------------------- | ------------------------------------------------------------------------------- |
| `command_invoked`, typed by the user | `typed`             | `true`. Claude Code wrote the `<command-name>` record. See [Unknown](#unknown). |
| `command_invoked`, Skill tool        | `tool`              | `toolUseResult.success === true`                                                |
| `agent_invoked`                      | `tool`              | `true` when `agentType` was read from `.meta.json`, otherwise `false`           |

`source` is decided by which record the event came from, not by a field.

## System records

The event types below are proposed, not in the v2 payload document
(docs/contracts/proposed-fields.md). Each maps one record. Every key is left
out when the record does not have it, never sent as 0. Strings are kept only
when they are a short identifier (letters, digits, `_`, `.`, `:`, `-`), so
error text or a path is never copied into one. Each needs a `timestamp`.

| Event                  | Source                                     | Read                                                                                                                                                                             | Never read                                                                      |
| ---------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `api_error`            | `system` `api_error`                       | `error.status` to `error.status`, `retryAttempt`, `maxRetries`, `retryInMs`, `source` (`request_retry` or `connection_retry`) to `retry`                                         | `error.message`, `error.formatted`, the rest of `error`                         |
| `api_error`            | `assistant` with `isApiErrorMessage: true` | `apiErrorStatus`, `apiErrorType`, `error` (class), `streamCutCause` to `error`. `quotaLimits.status`, `.rateLimitType`, `.resetsAt` (epoch seconds, sent as RFC 3339) to `quota` | `apiError`, `apiErrorParams`, the message text, the other `quotaLimits` keys    |
| `context_compacted`    | `system` `compact_boundary`                | `compactMetadata.trigger` (`auto` or `manual`), `.preTokens`, `.postTokens`, `.durationMs`                                                                                       | `content`, `logicalParentUuid`, record IDs and tool names in `compactMetadata`  |
| `stop_hooks_ran`       | `system` `stop_hook_summary`               | `hookCount`, each `hookInfos[].durationMs`, the length of `hookErrors`, `preventedContinuation`                                                                                  | `hookInfos[].command`, `hookErrors` text, `hookAdditionalContext`, `stopReason` |
| `model_fallback`       | `system` `model_refusal_fallback`          | `apiRefusalCategory`, `originalModel`, `fallbackModel`                                                                                                                           | `apiRefusalExplanation`, `apiRefusalCyberVerification`, request and record IDs  |
| `turn_completed`       | `system` `turn_duration`                   | `pendingBackgroundAgentCount`. No event when it is missing                                                                                                                       | `durationMs` and `messageCount` (not proposed yet)                              |
| `scheduled_task_fired` | `system` `scheduled_task_fire`             | `cronKind`, `taskKind`, `noOpStreak`                                                                                                                                             | `cron`, `taskId`, `prompt`, `content`, `streakStartedAt`, `foldedUuids`         |

`api-request-route` has no `timestamp`, and Claude Code writes it again
whenever the route is set (more than once in most local files). The adapter
keeps the last `provider` in the cursor and puts it on each `token_usage`
after it. `unrecorded` (seen locally, next to `customEndpoint`) clears it.
`credential` is never read.

## What the adapter emits

`packages/collector/src/adapters/claude-code/`. Every event ID is
`eventId('claude-code', type, ...sourceKey)`. What each event's `sourceKey`
is built from is in [Event identity](#event-identity).

| Event                  | From                                                                                                                            | Data                                                                                                                                                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionStart`         | First record with a `timestamp`                                                                                                 | Nothing. Not emitted for a subagent that has a parent.                                                                                                                                                                                                                                      |
| `sessionEnd`           | Each `cost-state` with a new `startTime` (one per process exit)                                                                 | `duration_s` from that process's `totalDuration`. `occurred_at` is the last record's timestamp. A resumed session has one per process.                                                                                                                                                      |
| `token_usage`          | First `assistant` record of each `message.id`, except `<synthetic>`                                                             | `input`, `output`, `cache_read`, `cache_write`, each only if reported. None reported: `status: "no-data"` and `tokens: {}`. `loop_count` is the length of `usage.iterations`, else 1. `ext.fwcoach.api_provider` from the last `api-request-route`, and `aborted_mid_stream` when recorded. |
| `postToolUse`          | A successful `tool_result`                                                                                                      | Tool name and duration. `artifacts: []`.                                                                                                                                                                                                                                                    |
| `tool_failed`          | `is_error: true`, a Bash `toolUseResult.interrupted: true`, or `toolDenialKind`                                                 | Tool name and duration. `failure_type` (`denied` or `interrupt`), `is_interrupt` and `ext.fwcoach.denial` only when recorded. See [Tool failures](#tool-failures).                                                                                                                          |
| `command_invoked`      | A typed slash command, or a Skill tool result                                                                                   | `type: "commands"`, `source: "typed"`, or `type: "skills"`, `source: "tool"`, with `plugin` from the ID prefix. An unsafe typed name is skipped. An unsafe skill name goes out as `unknown`.                                                                                                |
| `agent_invoked`        | An `Agent` or `Task` tool result                                                                                                | Agent type from `meta.json`, `unknown` if unreadable. `subagent` (duration, `resolvedModel`, status) only for a foreground run. See [Invocations](#invocations) for `resolved` and `source`.                                                                                                |
| `api_error`            | A `system` `api_error` record (a retry), or a `<synthetic>` `assistant` record with `isApiErrorMessage: true` (the error shown) | See [System records](#system-records).                                                                                                                                                                                                                                                      |
| `context_compacted`    | A `system` `compact_boundary` record                                                                                            | See [System records](#system-records).                                                                                                                                                                                                                                                      |
| `stop_hooks_ran`       | A `system` `stop_hook_summary` record                                                                                           | See [System records](#system-records).                                                                                                                                                                                                                                                      |
| `model_fallback`       | A `system` `model_refusal_fallback` record                                                                                      | See [System records](#system-records).                                                                                                                                                                                                                                                      |
| `turn_completed`       | A `system` `turn_duration` record with `pendingBackgroundAgentCount`                                                            | See [System records](#system-records).                                                                                                                                                                                                                                                      |
| `scheduled_task_fired` | A `system` `scheduled_task_fire` record                                                                                         | See [System records](#system-records).                                                                                                                                                                                                                                                      |

Subagent events carry `ext.fwcoach.{is_subagent, parent_session_id,
subagent_id}` and the parent's `session_id`. An orphan's session is
`<claimed parent id>:agent-<agentId>`, with `orphan: true` and no
`parent_session_id`. Orphan status is decided on the file's first read and
kept in the cursor.

The cursor has one entry per file, keyed by its path under `projects/`. It
holds the byte offset, the line count, a hash of the file's first bytes, the
last timestamp and folder name, the `startTime` of the last process exit,
tool calls waiting for a result, the last `message.id` counted, the orphan
flag, and how many passes the file was held for a `meta.json`. It never
leaves the machine.

**Drift.** `drift.ts` checks the record type of every line against the
[Record types](#record-types) table. It checks field names only on the
records the adapter reads, `user`, `assistant`, `system` and `cost-state`,
plus the keys of `message.usage`. Fields of other record types are not
checked. Unknown types and fields, and complete lines that are not JSON, are
counted (`adapter.drift()`) and skipped. Parsing carries on with the rest of
the file. The first sighting of each name logs one warning, and the count of
malformed lines is logged once per file per pass. How names are bucketed and
capped, and that counts are cumulative, is under [Record types](#record-types).
Fields added up to 2.1.353 are listed under [Fields not read](#fields-not-read).
A field there whose meaning is not settled is known to drift anyway, so the
counter stays quiet on a known format. It is still not read.

**Reconciliation.** `tokens.test.ts` compares per-session totals, with
subagents inside their parent, against `cost-state` or the hand-checked
`fixtures/claude-code/tokens.json`, and reports each class more than 1% off.
It also fails if a case produces a different set of sessions than
`tokens.json` lists. On this install, both probe sessions and the fresh e2e
session matched `cost-state` exactly. The one interactive session with side
requests did not, as expected.

## Safe reading

- Transcripts are append only. A record is written as one line ending in
  `\n`. The adapter keeps a byte offset per file and stops before a last line
  with no newline, which is a write in progress.
- The tail is read in chunks of 1 MiB, and only up to a newline is decoded,
  so a character split by a chunk boundary is decoded whole and a large
  first pass never builds one huge string. A line over 64 MiB is skipped
  without being decoded and counted as malformed.
- CRLF line endings need nothing special: `\r` is JSON whitespace.
- A tool name, an agent type and an agent result `status` are sent only when
  they match `^[\w.:-]{1,128}$`. A tool name or agent type that does not goes
  out as `unknown`, and such a status is treated as not recorded. Each is
  counted in the same warning as refused command and skill names.
- A complete line that is not a JSON object is skipped and counted. The
  count is logged once per file per pass, never the line.
- A replaced file is read again from the top. The cursor keeps a hash of the
  first `min(4096, offset)` bytes. A transcript only grows by appending, so
  those bytes never change while it is the same file. A file shorter than the
  offset, or one whose first bytes changed (same size or bigger), was
  replaced. Event IDs are stable, so a re-read is de-duplicated upstream.
- A file that cannot be read (deleted, permissions) keeps its old cursor and
  is retried next pass. The error code is logged, never the path. Its events
  are only kept if the whole read succeeds.
- `detect()` reports the `projects-jsonl` layout only when it finds a
  `<project>/<sessionId>.jsonl`. A `projects/` folder with entries but no such
  file is reported as an unknown layout with a warning.
- Files are opened read only and never locked. No file under `<claude>` is
  written, renamed or touched.
- `.meta.json` is small and read whole, with `fs/promises`. It has a
  `finished` flag, so it may be rewritten while the subagent runs. Before a
  transcript with new lines is parsed, its session's `.meta.json` files are
  read. One that fails to parse is tried 3 times, 50 ms apart. If it still
  fails, the transcript is held (its cursor does not move) and tried next
  pass, for up to 5 passes. After that its agents go out as `unknown` with
  `resolved: false`, so a broken file cannot stall the session. The count is
  kept, so later lines are read without a hold while any `.meta.json` in the
  session still fails. It resets once they all read.
- A tool call still waiting for a result is kept in the cursor until its
  result arrives, up to 500 calls, oldest dropped first. All of them are
  dropped at a `cost-state`, since the process that made them has exited.
  A result written after that by a resumed process is not matched.

## Unknown

- Whether a mistyped slash command still writes a `<command-name>` record. If
  it does, a typed `command_invoked` says `resolved: true` for a command that
  does not exist.
- Whether a resumed process restores the earlier process's totals into its
  `cost-state`. The second `cost-state` seen in a file always had the first
  one's `startTime` and equal totals, so it was the same process writing
  twice, not a resume. Two different `startTime` values in one file were
  never seen. If a resumed process does carry totals over, summing
  `duration_s` over a session's `sessionEnd` events counts the first process
  twice. Reconciliation uses the last `cost-state`.
- How an interrupted tool call is recorded. No `interrupted: true` was seen.
- `failure_type` other than `interrupt`. Claude Code keeps the reason only in
  error text, which is never read.
- Whether `cleanupPeriodDays` removes `<sessionId>/subagents/` along with the
  transcript. This decides how common orphans are.
- A false orphan. If the parent transcript is cleaned up and the collector's
  cursor is lost too (reinstall, a deleted state file), the subagent file is
  read again from the top with no parent next to it, and becomes an orphan
  session. Its events keep their `sourceKey` (the scope is the parent ID and
  `agentId` either way), so ingestion de-duplicates the ones already sent.
  What is new is a `sessionStart` for the orphan session, so it shows up as
  an extra, empty session. Rare, since it needs both losses.
- Nested subagents (`spawnDepth` 2). The probe only reached depth 1.
- How an IDE session (`entrypoint` other than `cli`) differs. Only the CLI was
  tested.
- Whether a synchronous Agent call's result still carries token totals. Every
  `claude -p` probe on 2.1.336 ran the subagent in the background
  (`isAsync: true`), even when asked to wait.
- The meaning of the fields under [Fields not read](#fields-not-read) marked
  "Not evident". Known to drift, never read.
