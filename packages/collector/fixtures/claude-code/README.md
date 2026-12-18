# Claude Code fixtures

Synthetic transcripts for the adapter's golden-file tests. Each folder is one
case: `claude/` stands in for `~/.claude`, and `expected.json` holds the
events it must produce.

| Case            | What it covers                                                                                                       |
| --------------- | -------------------------------------------------------------------------------------------------------------------- |
| `normal`        | A prompt, tool calls that succeed, fail and are interrupted, a typed slash command, the end                          |
| `subagent`      | An Agent call and the subagent's own transcript and `meta.json`                                                      |
| `orphan`        | A subagent transcript whose parent transcript is gone                                                                |
| `truncated`     | A last line Claude Code is still writing                                                                             |
| `missing-usage` | An assistant response with no `usage` block                                                                          |
| `skill`         | A plugin skill invoked through the Skill tool, and two canary calls whose skill name is free text or a relative path |
| `encoding`      | CRLF line endings, 2, 3 and 4 byte UTF-8 characters, malformed lines, a repeated exit record                         |
| `newer-fields`  | Every field and record type first seen in 2.1.295 to 2.1.339, one tool cut short by a sent prompt, one denied tool   |

`tokens.json` holds, per case, every session the case must produce and its
token totals, summed by hand from the transcripts one response at a time,
with each subagent counted inside its parent. It is the independent count for
the reconciliation test, which also fails if a case produces a session that
is not listed or misses one that is. Update it
by hand, never from the adapter's output.

One response in `normal` has two entries in `usage.iterations`. That shape is
assumed, not observed: every real record checked had one entry.

Every free-text field, path and tool input contains the word `CANARY`. No
produced event may contain it.

Records follow the shapes in [docs/formats/claude-code.md](../../../../docs/formats/claude-code.md).
Nothing was copied from a real session. To change what a case produces, edit
the transcript, then run:

```sh
UPDATE_GOLDEN=1 pnpm vitest run --project unit packages/collector/src/adapters/claude-code
```

and review the diff in `expected.json`.
