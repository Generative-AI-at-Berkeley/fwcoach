---
'@fwcoach/collector': minor
---

The Cursor Agent adapter reads CLI transcripts under `~/.cursor/projects/<project>/agent-transcripts/` as the `cursor-agent` harness, with a byte-offset cursor per file. It sends `sessionStart`, `postToolUse` and `agent_invoked`. Subagent runs roll into their parent session, and an orphan is its own session. The transcripts record no tokens, so it sends no `token_usage`.
