# Cursor format (IDE and Cursor Agent)

- Versions observed: Cursor IDE 3.6.31 on macOS 26 (Darwin 25.4). The database
  also held sessions written by earlier versions of the same install. Which
  versions is not recorded. Cursor Agent CLI: none, see below.
- Last verified: 2026-12-14 by AG-3

The IDE and the CLI agent are two harnesses, `cursor` and `cursor-agent`
(spec 6.2). They store sessions in different places and in different formats,
so each has its own adapter.

The IDE half of this document was checked against a real install. Only key
names, value types and counts were looked at. The Cursor Agent half was not:
the machine had no CLI session on it. It is written from the spec and the
notes of the closed upstream PRs #162 and #224, and every claim in it is
marked "to verify".

## Where it stores things

The Cursor user folder is `~/Library/Application Support/Cursor/User` on macOS.
On Linux it should be `~/.config/Cursor/User` and on Windows
`%APPDATA%\Cursor\User`, as for any VS Code fork. Only macOS was checked.

| Path                                                     | What                                | Format                             | Notes                                                                                             |
| -------------------------------------------------------- | ----------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| `<user>/globalStorage/state.vscdb`                       | Every IDE session, all workspaces   | SQLite, tables below               | 13 MB after light use. Reported over 1 GB on busy machines. Where the IDE adapter reads sessions. |
| `<user>/workspaceStorage/<hash>/workspace.json`          | Which folder the workspace is       | JSON                               | `folder` is a URI. Read for its last segment only.                                                |
| `<user>/globalStorage/state.vscdb.backup`                | Cursor's own copy                   | SQLite                             | Not read.                                                                                         |
| `<user>/workspaceStorage/<hash>/state.vscdb`             | Per-workspace UI state              | SQLite `ItemTable`                 | `composer.composerData` lists the workspace's composer IDs. Read for workspace names only.        |
| `~/.cursor/projects/<project>/agent-transcripts/`        | Agent sessions, IDE and CLI         | JSON lines                         | The IDE writes here too, for its own chats. See Sessions and subagents.                           |
| `~/.cursor/chats/<hash>/<session>/store.db`              | Cursor Agent sessions, second store | SQLite                             | To verify. Some tooling reports sessions here. Not read.                                          |
| `~/.cursor/ai-tracking/ai-code-tracking.db`              | AI-written line attribution         | SQLite                             | Holds code hashes per commit. Not read.                                                           |
| `~/.cursor/skills/`, `~/.cursor/skills-cursor/`          | Installed skills                    | Folders with a Markdown definition | See Skills.                                                                                       |
| `<workspace>/.cursor/rules/`, `<workspace>/.cursorrules` | Project rules                       | Markdown                           | See Skills.                                                                                       |

`state.vscdb` has two tables with the same shape:

```sql
CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
```

`ItemTable` is VS Code's own settings store. It also holds Cursor's sign-in
tokens (`cursorAuth/*`), so the adapter never selects from it.

`cursorDiskKV` holds the sessions. The key prefix says what a row is:

| Key                                    | Value                | What                                                                |
| -------------------------------------- | -------------------- | ------------------------------------------------------------------- |
| `composerData:<composerId>`            | JSON text            | One session ("composer"). Rewritten every time the session changes. |
| `bubbleId:<composerId>:<bubbleId>`     | JSON text            | One message or tool call ("bubble") of that session.                |
| `agentKv:blob:<sha256>`                | BLOB, JSON or binary | The agent loop's own message store, keyed by content hash.          |
| `checkpointId:<composerId>:<id>`       | JSON text            | File state for undo. Holds paths and diffs. Not read.               |
| `composer.content.<sha256>`            | Text                 | File content before and after an edit. Not read.                    |
| `ofsContent:*`, `inlineDiff:*`, others | Mixed                | Editor state. Not read.                                             |

`composerId` is a UUID. Some bubbles sit under an 88 character ID instead:
two runs of letters, digits, `-` and `_` joined by a newline, with no
`composerData` row. What writes those is not known (see Unknown). The adapter
sends such an ID with the newline replaced by `:`. A tool call ID can have
the same two-part shape. It is only compared, never sent.

## Fields we read

### IDE: `composerData:<composerId>`

Read as JSON. `_v` is the record version: 13 and 16 were seen in one database.

| Field (source)                          | Maps to                         | Always present?       | Notes                                                                                    |
| --------------------------------------- | ------------------------------- | --------------------- | ---------------------------------------------------------------------------------------- |
| `composerId`                            | `session.session_id`            | Yes                   | Same as the key suffix.                                                                  |
| `createdAt`                             | `sessionStart.occurred_at`      | Yes                   | Unix milliseconds.                                                                       |
| `fullConversationHeadersOnly[]`         | Whether the session has started | Yes, may be empty     | `{bubbleId, type}` per bubble, in order. Empty on a draft, and most rows are drafts.     |
| `modelConfig.modelName`                 | `model.name`                    | Yes                   | `default` when the engineer left the model on auto. The model that ran is not recorded.  |
| `stopHookLoopCount`                     | `data.generation.loop_count`    | Yes                   | On `token_usage`. The count the Cursor hook reports as `loop_count`.                     |
| `subagentInfo.parentComposerId`         | Subagent link                   | Only on subagent runs | See Sessions and subagents.                                                              |
| `subagentInfo.rootParentConversationId` | Subagent link                   | Only on subagent runs | The top-level session of a nested run.                                                   |
| `workspaceIdentifier.uri.fsPath`        | `repo.name`                     | About one row in ten  | Basename only. The path never leaves the machine. Otherwise see Workspaces.              |
| `conversationMap`                       | Nothing                         | Yes, always `{}`      | Older versions kept bubbles inline here. A row that still does is reported, not read.    |
| `name`, `subtitle`, `text`, `richText`  | Never read                      |                       | Session title and draft prompt. Content.                                                 |
| `totalLinesAdded`, `totalLinesRemoved`  | Not read                        | Yes                   | Session totals. The per-edit counts below are used instead, so nothing is counted twice. |
| `usageData`                             | Not read                        | Yes, always `{}`      | Empty on 3.6.                                                                            |

### IDE: Workspaces

Most `composerData` rows have no `workspaceIdentifier`. For those the name
comes from `workspaceStorage/`, one folder per workspace opened:

- `workspace.json` has `folder`, a URI such as `file:///home/dev/example-repo`.
  The name is its last path segment, URI-decoded. A remote URI's host is
  dropped with the rest. A multi-root workspace has `workspace` (a
  `.code-workspace` file) instead, names no single repository, and gives no name.
- That folder's `state.vscdb` has `ItemTable` key `composer.composerData`,
  whose `allComposers[].composerId` are the sessions opened there. Only that
  key is selected, and only the IDs are read: each entry also has the title.
- A subagent run takes its root session's workspace.

The database is opened like the global one, immutable and read only. A
workspace is read again only when `workspace.json` or `state.vscdb` changes
size or time, and only in a pass where some session record has no name. One
that cannot be read keeps its last answer and is counted in the pass's warning.

On the machine checked, 2 of 10 top-level sessions named a workspace in
`composerData` and 3 more were found this way. The rest were in workspaces
whose folder had been removed, or in no workspace.

### IDE: `bubbleId:<composerId>:<bubbleId>`

Read as JSON. `_v` was 3 on every row.

| Field (source)                               | Maps to                                      | Always present?          | Notes                                                                                                       |
| -------------------------------------------- | -------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `type`                                       | Which side wrote it                          | Yes                      | 1 is the user, 2 is the assistant.                                                                          |
| `createdAt`                                  | `occurred_at`                                | Yes                      | RFC 3339 UTC.                                                                                               |
| `tokenCount.inputTokens`, `.outputTokens`    | `token_usage` `data.tokens.input`, `.output` | Key yes, value see below | Both 0 on every bubble on 3.6. See Tokens and credits.                                                      |
| `toolFormerData.name`                        | `data.tool.name`                             | On tool calls            | For example `edit_file_v2`, `read_file_v2`, `run_terminal_command_v2`. Cursor's own tool ID, not free text. |
| `toolFormerData.status`                      | Event type                                   | On tool calls            | `completed` makes `postToolUse`, `error` makes `tool_failed`, `loading` is not finished and makes nothing.  |
| `toolFormerData.toolCallId`                  | Join key to `agentKv`                        | On tool calls            | Never sent.                                                                                                 |
| `toolFormerData.params` (JSON text)          | `subagentType` only, on `task_v2`            | Most tool calls          | Holds paths, commands and the subagent prompt. Only the one key is taken, and only for the subagent tool.   |
| `toolFormerData.additionalData.status`       | `data.subagent.status`                       | On `task_v2`             | `success` seen.                                                                                             |
| `toolFormerData.rawArgs`, `.result`          | Never read                                   |                          | Tool arguments and output. Content.                                                                         |
| `text`, `richText`, `thinking`, `codeBlocks` | Never read                                   |                          | Prompt and response text.                                                                                   |
| `modelInfo.modelName`                        | Not read                                     | User bubbles only        | Same value as the session's `modelConfig.modelName`.                                                        |
| `turnDurationMs`, `thinkingDurationMs`       | Not read                                     | Some assistant bubbles   | No event carries a turn duration.                                                                           |

### IDE: `agentKv:blob:<sha256>`

About 60% of these rows are binary. The rest are JSON messages in the Vercel AI
SDK shape: `{role, content[], providerOptions}`. Only tool results are read,
and only two kinds of them, picked out in SQL by a key name so file content
in the other rows is never loaded:

| Field (source)                                                                  | Maps to                          | Always present?  | Notes                                                                   |
| ------------------------------------------------------------------------------- | -------------------------------- | ---------------- | ----------------------------------------------------------------------- |
| `content[].toolCallId` where `content[].type` is `tool-result`                  | Join key                         | Yes              | Equal to the bubble's `toolFormerData.toolCallId`.                      |
| `providerOptions.cursor.highLevelToolCallResult.output.success.linesAdded`      | `ext.fwcoach.edit.lines_added`   | On file edits    | Tools `Write`, `StrReplace`, `ApplyPatch`.                              |
| `providerOptions.cursor.highLevelToolCallResult.output.success.linesRemoved`    | `ext.fwcoach.edit.lines_removed` | On file edits    |                                                                         |
| `providerOptions.cursor.highLevelToolCallResult.output.success.durationMs`      | `data.subagent.duration_ms`      | On subagent runs | A string of digits.                                                     |
| `...output.success.path`, `.diffString`, `.beforeFullFileContent`, and the rest | Never read                       |                  | The same object holds the path, the diff and both versions of the file. |

This is the `agentKv` join. The bubble says which session an edit belongs to
and when it happened. It does not say how big the edit was: its `result` is
only two content IDs. The size is on the tool result in `agentKv`, which has
no session and no timestamp. The two meet on `toolCallId`.

In the database checked, every tool bubble had its result in `agentKv` (416 of
416), and the result row was always written after the bubble row, usually
within 50 rows. So the adapter looks for results in a window of rows on both
sides of the rows it is reading. An edit bubble at the end of the table whose
result is not there yet is held back for a few passes. If the result never
comes, the event goes out without the `edit` block.

### Cursor Agent: `agent-transcripts` (to verify)

One JSON line per message. No line carries a timestamp, a token count or a
tool call ID.

| Field (source)                                                  | Maps to                    | Always present? | Notes                                                                                                   |
| --------------------------------------------------------------- | -------------------------- | --------------- | ------------------------------------------------------------------------------------------------------- |
| File name `<sessionId>.jsonl`                                   | `session.session_id`       | Yes             | A UUID.                                                                                                 |
| `role`                                                          | Which side wrote it        | Yes             | `user` or `assistant`.                                                                                  |
| `message.content[].type`                                        | Block kind                 | Yes             | `text` or `tool_use`.                                                                                   |
| `message.content[].name` on `tool_use`                          | `data.tool.name`           | Yes             | For example `Shell`, `Read`, `Write`. Sent as `postToolUse`, or `agent_invoked` for the subagent tools. |
| `message.content[].input.subagent_type` on `Task` or `Subagent` | `data.artifact.name`       | On subagents    | The only key of `input` that is read.                                                                   |
| `message.content[].text`, the rest of `input`                   | Never read                 |                 | Prompt text, response text and tool arguments.                                                          |
| File creation time                                              | `sessionStart.occurred_at` | Yes             | From the file system, since the transcript has no timestamps.                                           |
| File modification time when the line is read                    | `occurred_at` of the rest  | Yes             | An upper bound. Exact to the collection interval on a live session, to the session on a backfill.       |

The transcript records a tool call, not its result. So a call is reported
when it is made, with no duration, and a failed call cannot be told from a
finished one: the Cursor Agent adapter never sends `tool_failed`.

## Sessions and subagents

**IDE.** A session is one `composerData` row. Its ID is the composer ID. A
row with an empty `fullConversationHeadersOnly` is a draft the engineer never
sent, and makes no event. There is no record of a session closing: `status`
(`none`, `completed`, `aborted`) is the state of the last generation. So the
IDE adapter sends `sessionStart` and never `sessionEnd`.

A subagent run is its own composer with its own bubbles. Its `composerData`
has `subagentInfo`, with `parentComposerId` and `rootParentConversationId`.
Its events go out under the root session's ID with the subagent's composer ID
as `subagent_id` (ADR 0003). The parent side is a `task_v2` tool bubble, which
makes `agent_invoked`. Its `additionalData.subagentComposerId` names the child.

An orphan is a composer with `subagentInfo` whose root session has no
`composerData` row, for example because the engineer deleted the parent chat.
It is reported as its own session and is never merged into a guessed parent.

**Agent transcripts written by the IDE.** Cursor 3.6 also writes
`agent-transcripts/<composerId>/<composerId>.jsonl` (and `subagents/`) for
its own agent chats. On the machine checked, with no CLI installed, every
transcript and subagent file was named after a `composerData` row. Those
sessions are the IDE adapter's. The Cursor Agent adapter opens the IDE's
`state.vscdb` the same immutable way and skips any transcript whose session
or subagent ID has a `composerData` row, so nothing is reported under both
`cursor` and `cursor-agent`. If that database exists but cannot be read, the
Cursor Agent pass reads nothing and keeps its place. A transcript whose IDE
session was deleted can no longer be told apart and goes out as
`cursor-agent`.

**Cursor Agent** (to verify). A session is one transcript. Two layouts are
described: `agent-transcripts/<sessionId>.jsonl`, and
`agent-transcripts/<sessionId>/<sessionId>.jsonl` with subagent runs next to
it in `<sessionId>/subagents/<subagentId>.jsonl`. A subagent transcript rolls
into the session whose folder it is in. An orphan is a file under
`subagents/` with no parent transcript in either layout.

`<project>` is the workspace path with every separator replaced by `-`. That
cannot be reversed, since a folder name may contain `-` itself. So the Cursor
Agent adapter sends no `repo.name`.

## Tokens and credits

**IDE.** Every bubble has `tokenCount: {inputTokens, outputTokens}`. On 3.6.31
both were 0 on all 677 bubbles, user and assistant, in sessions that plainly
used tokens. So 0 and 0 is Cursor's default, not a measurement, and makes no
event. A bubble where either number is above 0 makes one `token_usage` with
both numbers as recorded. Earlier Cursor versions are reported to have filled
these in. Not checked.

When present the numbers are per bubble, not cumulative. Cache reads and
writes are not recorded. A subagent has its own bubbles, so a parent's bubbles
do not include its subagents.

`composerData.contextUsagePercent` and the bubble's
`contextWindowStatusAtCreation` describe how full the context window is. They
are not token counts and are not read.

**Cursor Agent.** The transcripts record no tokens, so the adapter sends no
`token_usage`.

On current versions the only source of Cursor token counts is the Cursor hook
(the pipeline's own `token_usage` events). The collector cannot replace it.

Cursor bills in requests and dollars on its server. Nothing local records
credits or cost.

## Skills

Installed skills and rules are read by the skill scanner (AG-4), not by these
adapters: `~/.cursor/skills/<name>/SKILL.md`, `~/.cursor/skills-cursor/` for
the ones Cursor ships, `<workspace>/.cursor/rules/*.mdc` and the older
`<workspace>/.cursorrules`. A skill outside the catalog goes out as `custom`
([proposed fields](../contracts/proposed-fields.md#skills-on-inventory_snapshot)).

A user bubble has `cursorRules[]` and `cursorCommands[]`, which look like the
rules and commands attached to that prompt. Both were empty on every bubble in
the database checked, so their shape is not known and invocations are not
mapped yet.

## Safe reading

`state.vscdb` is opened with `node:sqlite` through a URI with `mode=ro` and
`immutable=1`. The `sqlite3` binary is never run. Immutable means SQLite takes
no lock and creates no `-shm`, `-wal` or journal file, so the adapter cannot
block Cursor or change anything on disk. Nothing is ever written, vacuumed or
migrated.

The cost of immutable is that SQLite does not notice Cursor writing while we
read. The database was in rollback-journal mode (`journal_mode=delete`), so a
read during a commit can see a torn page. Any SQLite error ends the pass, its
events are thrown away, the cursor stays where it was, and the next pass
reads the same rows again. A single row that is not JSON is skipped and
counted. If a version switches to write-ahead logging, rows still in the
`-wal` file are invisible until Cursor checkpoints. They are picked up after
that, since they get higher row IDs.

Reading is incremental on `rowid`:

- Both tables are `UNIQUE ON CONFLICT REPLACE`, so an update deletes the row
  and inserts it again with a new, higher `rowid`. `rowid > last` therefore
  returns new and changed rows, and nothing else. Values of rows that do not
  match the key filter are never loaded.
- A pass reads a bounded number of rows and stops. A large database is
  caught up over several passes, and memory stays flat.
- A `rowid` is reused in one case: the newest row is deleted and another row
  is inserted. The cursor keeps the key and length of the last row it saw.
  When that row is still there with a different length it is read again. When
  another key has its `rowid`, the adapter starts again from the first row.
- Cursor vacuums the database (`cursor.storage.lastVacuumTimestamp`). SQLite
  kept every `rowid` across a vacuum when we tried it, but does not promise
  to. If the newest `rowid` is below the cursor, or the cursor's row is found
  at a lower `rowid`, the rows were renumbered and the adapter starts again
  from the first row. Event IDs are built from composer and bubble IDs, so a
  second read sends nothing new.
- A value over 8 MB is skipped and counted.

A session rewritten many times makes the same `sessionStart` each time. The
event ID is the same, so it is stored once.

Cursor Agent transcripts are read like Claude Code's: from a saved byte
offset, complete lines only.

## Performance

AG-3 asks for a 1 GB `state.vscdb` to parse in under 30 s cold and 3 s warm.
Synthetic databases come from `packages/collector/scripts/cursor-state-db.ts`,
the same code the unit tests use. Generate one with
`pnpm --filter @fwcoach/collector gen:cursor-fixture --dir <folder> --size-mb 1024`
(`--version 13` or `16` sets the composer `_v`). Time it with
`pnpm --filter @fwcoach/collector bench:cursor --dir <folder>`, which builds
the database first if the folder has none.

- Cold is a run with no saved cursor: passes of 20,000 rows back to back
  until the cursor stops moving, summed. The daemon spreads the same passes
  over its collection interval.
- Warm is one pass from the caught-up cursor, with nothing new and after one
  new 100-bubble session.
- The file was just written, so it sat in the page cache. A cold disk read
  was not measured (`purge` needs root).

Two mixes. "Default" is 100-bubble sessions with 4 kB of non-JSON `agentKv`
per bubble, since file contents make up most of a real database. "Sessions
only" has no `agentKv` padding, so the 1 GB is all JSON the adapter parses.
That is the worst case.

Measured on 2026-12-22, Apple M4, 10 cores, 16 GB, Node 22.22.3, macOS 26.
The machine was shared with other jobs. Load never fell below 8 during the
session, so the 1-minute load average is given with each run.

| Mix           | DB size | Rows      | Load | Cold, passes | Warm, idle | Warm, new session |
| ------------- | ------- | --------- | ---- | ------------ | ---------- | ----------------- |
| Default       | 1228 MB | 472,851   | 23.6 | 14.0 s, 25   | 0.00 s     | 0.02 s            |
| Default       | 1228 MB | 472,851   | 14.5 | 14.2 s, 25   | 0.00 s     | 0.03 s            |
| Sessions only | 1487 MB | 1,712,397 | 19.8 | 31.2 s, 87   | 0.00 s     | 0.00 s            |
| Sessions only | 1487 MB | 1,712,397 | 15.5 | 23.3 s, 87   | 0.00 s     | 0.01 s            |
| Default       | 1228 MB | 472,851   | 68   | 93.3 s, 25   | 0.00 s     | 0.09 s            |
| Sessions only | 1487 MB | 1,712,397 | 64   | 156.8 s, 87  | 0.00 s     | 0.00 s            |

Warm meets the target by three orders of magnitude, whatever the load. Cold
meets it on the default mix. The sessions-only worst case sits near the
limit and went over at load 19.8. At load 68 everything was slow, as the
last row shows. A CPU profile of the sessions-only mix showed no single
hotspot: about a quarter of the time each in SQLite row iteration and
`JSON.parse`, and an eighth in the `agentKv` result scan. Rerun on an idle
machine before relying on the cold numbers.

## Unknown

- **Cursor Agent, all of it.** No CLI session was available. Path, line shape
  and the subagent layout need checking against a live install before the
  `cursor-agent` numbers are trusted. The adapter warns and reads nothing when
  the layout is not the one described here.
- **`~/.cursor/chats/<hash>/<session>/store.db`.** Whether the CLI writes
  this instead of, or as well as, the transcripts. It may hold timestamps and
  the model, which the transcripts lack.
- **Bubbles under an 88 character ID.** 67 bubbles, 63 of them tool calls
  stuck in `loading`, with no `composerData` row. Likely a background or
  subagent run that was cut off. They are reported as their own session, with
  no subagent link since nothing names a parent.
- **Other record versions.** Only `_v` 13 and 16 on a composer and 3 on a
  bubble were seen, and the database does not say which Cursor version wrote
  which. The adapter reads a row with any other `_v` with the same field
  checks and logs the version once.
- **The legacy inline layout.** Bubbles inside `composerData.conversationMap`
  or a `conversation` array. Not seen. Detected and reported, not read.
- **Whether any current version fills `tokenCount`.** It is empty on 3.6.31
  with the model on auto. A named model or a different plan may differ.
- **Rejected edits.** `toolFormerData.userDecision` was `accepted` or absent.
  What a rejected edit looks like, and whether its line counts should count,
  is not known. They are sent as recorded.
- **Linux and Windows paths.** Assumed from VS Code. Not checked.
