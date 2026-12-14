---
'@fwcoach/collector': minor
'@fwcoach/contracts': minor
---

The Cursor IDE adapter reads sessions from `state.vscdb`, read-only and immutable, with a `rowid` cursor. It sends `sessionStart`, `postToolUse`, `tool_failed`, `agent_invoked`, and `token_usage` where Cursor recorded a count. Edits carry `ext.fwcoach.edit` line counts from the `agentKv` join. Contracts: `token_usage` `generation.loop_count` is optional, `GenerationStatus` names the statuses, and `ext.fwcoach.orphan` marks a subagent run whose parent is gone.
