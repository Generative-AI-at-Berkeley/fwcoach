# Claude Code format

- Versions observed: Claude Code 2.1.332 and 2.1.336 (CLI entrypoint), macOS 26 (darwin 25)
- Last verified: 2026-12-04 by the AG-2 owner, against two interactive sessions and two `claude -p` probe sessions run for this doc. One probe called a subagent, the Skill tool and a failing Read. The other ran a plugin skill as a slash command.
- Built and checked end to end on 2026-12-04: a fresh `claude -p` session with a subagent, a skill and tool calls went through `fwcoach run --dry-run` and into ingest-mock. All 304 events from the install passed the schemas, and a replay was stored as 304 duplicates.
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

| `type`                                                                          | Read?        | What it is                                                                                                            |
| ------------------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------- |
| `user`                                                                          | Yes          | A prompt (string `message.content`) or tool results (array of `tool_result` blocks).                                  |
| `assistant`                                                                     | Yes          | One content block of one API response. See [Tokens](#tokens-and-credits).                                             |
| `system`                                                                        | Counted only | `subtype` `turn_duration` (has `durationMs`, `messageCount`) or `away_summary`.                                       |
| `cost-state`                                                                    | Yes          | Written when the process exits. Per-model usage totals. Marks a session end.                                          |
| `attachment`                                                                    | No           | Context injected into the conversation (`attachment.type` has 20 values seen). Holds prompts, paths and tool schemas. |
| `api-request`, `api-request-blob`, `api-request-shape`                          | No           | Request bookkeeping. Holds system prompts and tool inputs.                                                            |
| `mode`, `permission-mode`, `session-owner`, `atis-latch`                        | No           | Session settings and account IDs.                                                                                     |
| `last-prompt`, `ai-title`                                                       | No           | Prompt text and a generated title.                                                                                    |
| `file-history-snapshot`, `file-history-delta`                                   | No           | Edit backups. Paths.                                                                                                  |
| `data-flow-records`, `tools-used`, `pr-link`, `queue-operation`, `derived-from` | No           | Bookkeeping. `pr-link` names a repository.                                                                            |

Not every type appears in every file: `cost-state` is missing from a session
still running, and `system` appeared in one of four files. Anything not in
this table is counted as drift.

## Fields we read

Only these. Everything else in a record is left alone.

| Field (source)                                 | Maps to                       | Always present?                                | Notes                                                                                                                        |
| ---------------------------------------------- | ----------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `sessionId`                                    | `session.session_id`          | On every record that has a `uuid`              | Equal to the file name for the parent. The parent's ID inside a subagent file.                                               |
| `uuid`                                         | `sourceKey`                   | On `user`, `assistant`, `system`, `attachment` | Unique per record. Records without one use their line number.                                                                |
| `timestamp`                                    | `occurred_at`                 | On the same records                            | RFC 3339 UTC. `cost-state` has none.                                                                                         |
| `version`                                      | `source.ide_version`          | On the same records                            | One value per file in every file we saw. Read per record anyway, since a resumed session could run under a newer CLI.        |
| `cwd`                                          | `repo.name`                   | On the same records                            | Basename only. The full path never leaves the machine.                                                                       |
| `promptId`                                     | `session.prompt_id`           | On `user` records                              | Groups the records of one user turn.                                                                                         |
| `isSidechain`, `agentId`                       | subagent link                 | Subagent files                                 | `true` and the file's `agentId` on every record of a subagent file.                                                          |
| `message.id`, `requestId`                      | `token_usage` `generation.id` | On `assistant`                                 | One API response spans several records. See below.                                                                           |
| `message.model`                                | `model.name`                  | On `assistant`                                 |                                                                                                                              |
| `message.usage.*`                              | `token_usage` `tokens`        | On `assistant`                                 | See [Tokens](#tokens-and-credits).                                                                                           |
| `message.content[].type`, `.id`, `.name`       | tool call                     | On `tool_use` blocks                           | Name only. `input` holds commands, paths and file contents. Never read, except below.                                        |
| `message.content[].tool_use_id`, `.is_error`   | tool result                   | On `tool_result` blocks                        | `is_error` is `false` or absent on success, `true` on failure. Never read `content`.                                         |
| `toolUseResult.interrupted`                    | `tool_failed` `is_interrupt`  | Bash results                                   | `toolUseResult` is a string (error text) when the tool failed. Never read the string.                                        |
| `toolUseResult.commandName`, `.success`        | skill invocation              | Skill results                                  | `commandName` equals the skill ID the model passed.                                                                          |
| `toolUseResult.agentId`, `.status`, `.isAsync` | `agent_invoked`               | Agent results                                  | Links to the subagent file. No token totals in 2.1.336.                                                                      |
| `<command-name>` tag                           | `command_invoked`             | Typed slash commands                           | Only when a string prompt starts with `<command-message>` or `<command-name>`. Only the tag's value, never `<command-args>`. |
| `cost-state.modelUsage`, `totalDuration`       | `sessionEnd`, reconciliation  | Once per process exit                          | See below.                                                                                                                   |
| `agentType` in `.meta.json`                    | `agent_invoked` artifact name | Subagent runs                                  | `general-purpose` seen. Read here so the Agent tool's input is never touched.                                                |

Never read: `message.content[].text`, `.thinking`, `.signature`, `.input`
(other than the Skill ID, which the result repeats), `tool_result.content`,
`toolUseResult` strings, `stdout`, `stderr`, `bashEditDiff`, `filePath`,
`gitBranch`, `wireToolInputs`, `wireIngestContext`, `serverClassifierContext`,
`permissionDecision`, `lastPrompt`, `aiTitle`, any `attachment`, any
`api-request*`, `session-owner` account IDs and `pr-link`.

## Sessions and subagents

A session is one `<sessionId>.jsonl`. There is no start record. The first
record with a `timestamp` is the start. `claude --resume` appends to the same
file, so one session can contain several process lifetimes.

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
- **Parent totals exclude subagents.** The subagent's usage is only in its own
  file. In the probe, `cost-state` equalled parent plus subagent on all four
  classes, to the token.
- **`cost-state` is Claude Code's own usage report**, written as the last
  record when the process exits: `modelUsage.<model>.{inputTokens,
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
  inventory.
- **Invoked by the model**: an `assistant` `tool_use` block with `name:
"Skill"`, then a tool result whose `toolUseResult` is `{commandName,
success}`. `commandName` is the skill ID, `<plugin>:<skill>` for a plugin
  skill (for example `acme-plugin:review`) and the bare name for a
  user skill.
- **Typed by the user** as a slash command: a `user` record whose string
  content starts with `<command-message>` and has
  `<command-name>/<plugin>:<skill></command-name>`. Built-in commands use the
  same tags without a plugin prefix.
- The `skill_listing` attachment lists the available skills. It is not read.

## What the adapter emits

`packages/collector/src/adapters/claude-code/`. Every event ID is
`eventId('claude-code', type, ...sourceKey)`. `sourceKey` is the session ID
(plus the agent ID in a subagent file), then the record `uuid`, or `line:N`
for records without one. `token_usage` is keyed on `message.id` instead, so
every record of one response maps to one ID.

| Event             | From                                             | Data                                                                                                                        |
| ----------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `sessionStart`    | First record with a `timestamp`                  | Nothing. Not emitted for a subagent that has a parent.                                                                      |
| `sessionEnd`      | `cost-state`                                     | `duration_s` from `totalDuration`. `occurred_at` is the last record's timestamp. A resumed session can end more than once.  |
| `token_usage`     | First `assistant` record of each `message.id`    | `input`, `output`, `cache_read`, `cache_write`, each only if reported. None reported: `status: "no-data"` and `tokens: {}`. |
| `postToolUse`     | A successful `tool_result`                       | Tool name and duration. `artifacts: []`.                                                                                    |
| `tool_failed`     | `is_error: true`, or `toolUseResult.interrupted` | `failure_type` `error` or `interrupt`.                                                                                      |
| `command_invoked` | A typed slash command, or a Skill tool result    | `type: "commands"`, `source: "typed"`, or `type: "skills"`, `source: "tool"`, with `plugin` from the ID prefix.             |
| `agent_invoked`   | An `Agent` or `Task` tool result                 | Agent type from `meta.json`. `subagent` only for a synchronous run.                                                         |

Subagent events carry `ext.fwcoach.{is_subagent, parent_session_id,
subagent_id}` and the parent's `session_id`. An orphan's session is
`<claimed parent id>:agent-<agentId>`, with `orphan: true` and no
`parent_session_id`. Orphan status is decided on the file's first read and
kept in the cursor.

The cursor has one entry per file, keyed by its path under `projects/`. It
holds the byte offset, the line count, the last timestamp and folder name,
tool calls waiting for a result, and the last `message.id` counted. It never
leaves the machine.

**Drift.** Record types and fields not listed in `drift.ts`, unknown keys in
`message.usage`, and complete lines that are not JSON are counted
(`adapter.drift()`) and skipped. Parsing carries on with the rest of the file.
The first sighting of each name logs one warning. The live run on 2026-12-04
flagged `user.queueSkipAttachments`, new since this doc was first written.
It is not read and stays counted until we know what it is.

**Reconciliation.** `reconcile.ts` compares per-session totals, with
subagents inside their parent, against `cost-state` or the hand-checked
`fixtures/claude-code/tokens.json`, and reports each class more than 1% off.
On this install, both probe sessions and the fresh e2e session matched
`cost-state` exactly. The one interactive session with side requests did not,
as expected.

## Safe reading

- Transcripts are append only. A record is written as one line ending in
  `\n`. The adapter keeps a byte offset per file and stops before a last line
  with no newline, which is a write in progress.
- Files are opened read only and never locked. No file under `<claude>` is
  written, renamed or touched.
- `.meta.json` is small and read whole, only to name the agent on
  `agent_invoked`. If it cannot be read, the event goes out once with
  `artifact.name: "unknown"` and `resolved: false`. It is not retried.

## Unknown

- Whether `cleanupPeriodDays` removes `<sessionId>/subagents/` along with the
  transcript. This decides how common orphans are.
- Nested subagents (`spawnDepth` 2). The probe only reached depth 1.
- How an IDE session (`entrypoint` other than `cli`) differs. Only the CLI was
  tested.
- Whether a synchronous Agent call's result still carries token totals. Every
  `claude -p` probe on 2.1.336 ran the subagent in the background
  (`isAsync: true`), even when asked to wait.
- Whether a second `cost-state` in one file (seen once, after a resume) is
  cumulative or covers only the resumed process. Its values equalled the first
  one in the one case we saw. Reconciliation uses the last one.
- What `user.queueSkipAttachments` means. Counted as drift.
