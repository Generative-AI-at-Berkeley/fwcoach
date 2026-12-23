# Kiro format

- Versions observed: Kiro IDE 1.6.8 (stable, darwin-arm64), macOS, fresh install
- Last verified: 2026-12-09 by the AG-4 owner, against a throwaway workspace: two synthetic chats and one spec task run with three subagents
- Not yet observed: the Kiro CLI, an installed Power. See [Unknown](#unknown).

Kiro 1.6.8 does not match the layouts the spec lists. The IDE now writes
sessions under `~/.kiro/sessions/` in a third layout (workspace buckets, a
per-session folder, lease files instead of `.lock` files). The IDE's
`globalStorage/kiro.kiroagent/` folder held no chat history in our test. The
adapter has to detect layouts and treat anything unrecognised as a warning.

## Where it stores things

`<bucket>` is the first 16 hex characters of SHA-256 over the workspace's
absolute path. We confirmed this by hashing the test workspace path. The same
digest, 32 characters long, names the workspace folder under
`globalStorage/kiro.kiroagent/`.

| Path                                                                             | What                                       | Format                                         | Notes                                                                                                                                     |
| -------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.kiro/sessions/<bucket>/sess_<uuid>/session.json`                             | Session metadata                           | JSON                                           | Rewritten in place as the session changes. Has `title`, `agentMode`, `modelId`, `createdAt`, `lastModifiedAt`, `status`.                  |
| `~/.kiro/sessions/<bucket>/sess_<uuid>/messages.jsonl`                           | Every event in the session                 | JSONL, one `{id, timestamp, payload}` per line | Appended. The main source for the adapter.                                                                                                |
| `~/.kiro/sessions/<bucket>/sess_<uuid>/snapshots/<8 hex>/`                       | Copies of files before and after each edit | Raw files plus `.hash`                         | File contents. Never read.                                                                                                                |
| `~/.kiro/sessions/<bucket>/.index/index.json`                                    | Session list for one workspace             | JSON, `schemaVersion: 3`                       | `entries[]` with id, title, mode, timestamps, workspace paths. Has its own `.lock`.                                                       |
| `~/.kiro/session-index/<bucket>.jsonl`                                           | Append log of index changes                | JSONL `{op, sessionPath, at}`                  | `op: "add"` seen. `at` is epoch ms. Cheapest way to find new sessions.                                                                    |
| `~/.kiro/session-leases/sess_<uuid>.lease`                                       | Which process has the session open         | JSON                                           | `pid`, `parentPid`, `acquiredAt`, `clientName` (`kiro-ide`), `hostId` (machine hostname, never read). Still present after the turn ended. |
| `~/.kiro/sessions/<bucket>/sess_<uuid>/sub-executions/<subSessionId>.jsonl`      | Events from one subagent run               | JSONL, same line shape as `messages.jsonl`     | Written while the run is going. No `usage_summary`. See [Sessions and subagents](#sessions-and-subagents).                                |
| `~/.kiro/spec-sessions/<bucket>.json`                                            | Which session runs each spec               | JSON object, spec name to session id           | The spec name is project content. Not read.                                                                                               |
| `~/.kiro/session-relationships/`                                                 | Unknown                                    | Unknown                                        | Only a `.lock`, even after three subagents ran. Not read.                                                                                 |
| `~/.kiro/workspace-roots/<bucket>/`                                              | Workspace registration                     | Directory                                      | Empty in our test.                                                                                                                        |
| `~/.kiro/steering/*.md`                                                          | Global steering files                      | Markdown with front matter                     | Kiro's user-scope skill equivalent.                                                                                                       |
| `<workspace>/.kiro/steering/*.md`                                                | Workspace steering files                   | Markdown with front matter                     | Not created in our test, documented by Kiro. To verify.                                                                                   |
| `<workspace>/.kiro/specs/<name>/{requirements,design,tasks}.md`                  | Spec documents                             | Markdown                                       | Project content, not skills. Not inventoried.                                                                                             |
| `~/.kiro/powers/registries/`                                                     | Powers                                     | Unknown                                        | Empty. No Power installed yet.                                                                                                            |
| `~/.kiro/logs/<timestamp>-<pid>/kiro.log`                                        | Agent log                                  | JSON lines                                     | Useful for debugging only. Not a data source.                                                                                             |
| `~/.kiro/identities/<sha256>/memories/memories.db`                               | Agent memory                               | SQLite                                         | Content. Never read.                                                                                                                      |
| `~/.kiro/settings/cli.json`                                                      | CLI settings                               | JSON                                           | `{}`, plus `cli.json.lock`.                                                                                                               |
| `~/Library/Application Support/Kiro/User/globalStorage/kiro.kiroagent/<32 hex>/` | IDE agent storage per workspace            | Directory                                      | Empty in our test.                                                                                                                        |
| `~/Library/Application Support/Kiro/User/globalStorage/state.vscdb`              | VS Code state                              | SQLite `ItemTable`                             | Only UI and onboarding keys (`kiro.*`). No sessions.                                                                                      |
| `~/Library/Application Support/Kiro/User/workspaceStorage/<hash>/workspace.json` | Workspace folder mapping                   | JSON                                           | VS Code style. The adapter does not need it, since `session.json` carries the workspace path.                                             |

## Fields we read

Every `messages.jsonl` line is `{id, timestamp, payload}`. `payload.type` is
the discriminator. Lines seen, in order of one turn: `agent_note`, `user`,
`turn_start`, `steering_inclusion`, `session_metadata`, `tool_call`,
`pending_interaction`, `assistant`, `interaction_resolved`, `tool_result`,
`usage_summary`, `session_event`, `turn_end`, `session_start`.

| Field (source)                              | Maps to                      | Always present?         | Notes                                                                               |
| ------------------------------------------- | ---------------------------- | ----------------------- | ----------------------------------------------------------------------------------- |
| `session.json` `id` (`sess_<uuid>`)         | `session.session_id`         | Yes                     | Same as the folder name.                                                            |
| `session.json` `createdAt`                  | `sessionStart.occurred_at`   | Yes                     | RFC 3339 UTC.                                                                       |
| `session.json` `modelId`                    | `model.name`                 | After the first turn    | `auto` in our test. The model actually used is not recorded.                        |
| `session.json` `agentMode`                  | `data` (mode)                | Yes                     | `vibe` seen. Spec mode not seen as a value yet.                                     |
| `session.json` `workspacePaths[0]`          | `repo.name`                  | Yes                     | Basename only. The full path never leaves the machine.                              |
| line `timestamp`                            | `occurred_at`                | Yes                     | RFC 3339 UTC, written when the line is appended.                                    |
| `turn_start.turnId` / `executionId`         | `session.prompt_id`          | Yes                     | Equal to each other in every turn we saw. Use `turnId`.                             |
| `tool_call.toolName`, `toolCallId`          | `data.tool.name`             | Yes                     | `read_file`, `execute_bash` and others. Ignore `args`: it holds paths and commands. |
| `tool_result.success`                       | `tool_failed` when `false`   | Yes                     | Kiro records no failure type, so `failure_type` and `is_interrupt` are left out.    |
| `usage_summary.promptTurnSummaries[].usage` | `ext.fwcoach.credits.amount` | Once per completed turn | With `unit: "credit"`. See [Tokens and credits](#tokens-and-credits).               |
| `usage_summary.elapsedTime`                 | turn duration                | Yes                     | Milliseconds.                                                                       |
| `usage_summary.requestIds[]`                | `generation.loop_count`      | Yes, so far             | Its length. Left out, never 0, if the list is missing.                              |
| `usage_summary.status`                      | `generation.status`          | Yes                     | `success` maps to `completed`. Anything else is `unknown` plus drift, never raw.    |
| `turn_end.stopReason`                       | turn outcome                 | Yes                     | `end_turn` seen.                                                                    |
| `steering_inclusion.documents[]`            | skill invocation             | When steering applied   | Steering file IDs used in this turn. Join to the inventory.                         |
| `session_start.steeringDocuments[]`         | skill invocation             | Yes                     | `{id, displayName, scope}`. Drop `content`.                                         |

Do not read: `user.content`, `assistant.content`, `assistant.reasoningSignature`,
`agent_note.content`, `session_start.content`, any `args`, `question`,
`command`, `filePath`, `checkpoint` or snapshot. `tool_result._meta.kiro.resources`
can name a Git hosting account and repository, so drop it too. Lease files carry
`hostId`, the machine hostname. The adapter never opens lease files at all.

## Sessions and subagents

A session is one `sess_<uuid>` folder. A turn runs from `turn_start` to
`turn_end`, and every line in between carries the same `turnId`. Approvals
(`pending_interaction`, `interaction_resolved`) sit inside the turn.

A spec task run (`agentMode: "spec"`) delegated three subagents. Each run is
bracketed in the parent's `messages.jsonl`:

- `sub_agent_start`: `parentExecutionId` (the parent turn), `subSessionId`,
  `subAgentName` (`fast-task-workflow`, `spec-task-execution`), `toolName`,
  and `prompt`, `explanation` and `toolArgs`, which are content and never read.
- `sub_agent_complete`: `parentExecutionId`, `subSessionId`, `status`
  (`success` seen) and `response`, which is content.

The run's own events are in `sub-executions/<subSessionId>.jsonl`. Every
payload there has `executionId` (the parent turn) and `subExecutionId`. Types
seen: `steering_inclusion`, `tool_call`, `tool_result`, `assistant`. There is
no `turn_start`, `turn_end` or `usage_summary`.

What the adapter sends:

- One `agent_invoked` per `sub_agent_complete`, under the parent session.
  `duration_ms` is complete minus start. `model` is null because Kiro does not
  record the subagent's model. No token total.
- A sub-execution file is read once, whole, when the parent turn holding its
  `sub_agent_complete` is consumed. A running subagent waits with its turn.
- Failed tools from that file go out under the parent session with
  `is_subagent` and `subagent_id` set to `subSessionId` (ADR 0003). The event
  ID comes from `[sessionId, subSessionId, line.id]`.

`session-relationships/` stayed empty, so it is not read.

## Tokens and credits

Kiro records credits, not tokens. Nothing in the session files holds a token
count.

- `usage_summary` closes each turn. Each entry in `promptTurnSummaries[]` has
  a `unit` of `"credit"`, a `unitPlural` of `"credits"`, a `usage` float (for
  example 0.067), and `usedTools`. This is the per-turn number to record, with `spent_at` set
  to the line's `timestamp`.
- `session_metadata` `creditSplit` is written after each model request during
  the turn: `{main, delegated, auxiliary}`. `main` climbs within the turn. Its
  last value equalled `usage_summary.usage` in both turns we saw.
- `auxiliary` (about 0.006 per session) is not part of `usage_summary.usage`.
  It appears at turn start with an empty `executionId`. It is likely session
  housekeeping such as title generation. Record it as its own credits record
  so totals match what Kiro bills. The adapter sends the `auxiliary` of the
  last `creditSplit` in each turn as a `token_usage` with generation ID
  `auxiliary`. It was the same in every turn of a session, so it is treated
  as a running session value: the rollup keeps the newest value of a
  generation, which counts it once per session and day.
- `usage_summary.usage` includes `delegated`. In the spec run, final `main`
  (0.903) plus `delegated` (1.140) equalled `usage` (2.043). `delegated` grows
  only while a subagent runs and `main` only between runs. So the turn's
  credits already cover every subagent. The adapter sends credits once, on the
  turn, and never from a sub-execution (ADR 0003).
- A subagent's own credits are the change in `delegated` between its
  `sub_agent_start` and `sub_agent_complete`. Not sent yet: no field in the
  contract carries a subagent's credits without them being summed twice.
- Whether `creditSplit` resets per turn or accumulates across a session is not
  known. Both sessions had one turn. Use `usage_summary`, which is per turn by
  name.
- `session_metadata` `contextUsage.usagePercentage` is also emitted. We do not
  need it.

Credit `source` values: `kiro:messages.jsonl#usage_summary` for turns and
`kiro:messages.jsonl#creditSplit.auxiliary` for auxiliary usage. No rate is
recorded anywhere, so cost stays `null` (ADR 0005). The free plan's status bar
shows a monthly allowance ("0 / 50" before our test).

## Skills

- Steering files: `~/.kiro/steering/*.md` (scope `global`) and
  `<workspace>/.kiro/steering/*.md` (workspace). Front matter has `inclusion`
  (`always` in our test file). Kiro loaded our global file with no extra setup.
- Invocations: `steering_inclusion.documents[]` per turn, and
  `session_start.steeringDocuments[]` with `displayName` and `scope`. The
  document ID is a 63-character string that encodes the file location, so hash
  or map it to the inventory ID. Never upload it.
- Powers live under `~/.kiro/powers/`. We have not seen an installed one, so
  the manifest shape is not known.
- Specs (`.kiro/specs/`) are project documents, not skills.

## Safe reading

- Open every file read-only. Never touch `.lock`, `.lease` or index files.
- `session.json` and `index.json` are rewritten in place. Read the whole file
  and retry once on a JSON parse error rather than reading a half-written
  file.
- `messages.jsonl` is appended. Read only complete lines (ending in `\n`).
- A turn is complete when its `turn_end` line is present. The cursor is the
  byte offset just after the last `turn_end`, so a turn Kiro is still writing,
  in a session that is open right now, is read whole on a later pass with its
  credits. This is how an open session is handled: no lease is read, and a
  lease alone does not mean the session is mid-write anyway, because it stays
  after the turn ends.
- Drift (unknown types, lines that are not JSON objects) is counted only for
  lines up to that offset, so a bad line in an open turn counts once.
- The cursor also keeps the first line's `id`. If it changes, the file was
  rewritten (Kiro may compact it), and the session is read again from the
  start even when the new file is the same size. Stable event IDs mean the
  re-sent events de-duplicate upstream.
- Event IDs: build `eventId()` from `[sessionId, line.id]`. Every line in
  `messages.jsonl` has its own `id`, and all 95 lines across our two test
  sessions were unique. The id is derived from Kiro's own records, for example
  `<toolCallId>-call`, `<toolCallId>-result` or `<uuid>-usage`. A tuple such as
  `[sessionId, turnId, payload.type]` would collide: `creditSplit` is written
  several times per turn, and auxiliary credits have an empty `executionId`.
  Scope the id to the session because uniqueness across sessions is not
  confirmed. Do not use line numbers.

## Unknown

- **Kiro CLI**: not installed. The spec's three-file layout (`cli/<id>.json`,
  `<id>.jsonl`, `<id>.lock`) and the CLI's SQLite store are unverified. Next
  step: install the CLI and run one chat in the scratch workspace.
- **Spec mode**: a chat prompt for a spec ran in `vibe` mode. "Run all tasks"
  from the spec view started a session with `agentMode: "spec"`. Both parse the
  same way.
- **Subagent failure**: only `status: "success"` seen. Any other value maps to
  `unknown` and is counted as drift.
- **Powers**: none installed.
- **Line ids under compaction**: whether line ids survive when Kiro compacts
  context (`disableAutoCompaction: false` in `session.json`). If Kiro rewrites
  lines with new ids, re-reading would produce duplicate events.
- **Model**: only `auto` is recorded, with `reasoningModelId: "qdev::auto"`.
  The concrete model may not be knowable.
