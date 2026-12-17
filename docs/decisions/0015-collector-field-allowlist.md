# 0015: What the collector sends at each content level

- Status: proposed
- Date: 2026-12-06
- Deciders: AG-1 owner

## Context

AG-1 replaces the content policy's blocklist with a per-event allowlist: any
field not listed is removed on the device before upload. That needs a
decision on which named fields each level allows. Prompt text, response
text, file paths and file contents are never sent at L0 or L1, and that is
not reopened here.

Names are where the risk is. A built-in tool name like `Bash` says nothing
about the work. A repo folder name, a custom skill name, a custom tool name
or a private MCP server name can name a confidential project or file.

## Decision

- The default level is **L1**. `FWCOACH_CONTENT_LEVEL` can lower it to L0.
- L0 sends counts, durations, timestamps, harness, model, tokens and credits.
- L1 adds:
  - **Tool names**, only when the name is a built-in tool for that harness
    (`BUILTIN_TOOLS` in `packages/contracts`), listed in the tool catalog, or
    exposed by a cataloged MCP server (`mcp__<server>__<tool>`,
    `mcp_<server>_<tool>` or `mcp:<server>:<tool>`). An uncataloged MCP tool
    is sent as `mcp:custom`. Any other custom tool is sent as `custom`.
  - **Skill, command and subagent names**, only when the name is in the known
    catalog. Any other name is sent as `custom`.
  - **Error types on failed tools**, only as a fixed category. Free text is
    never sent.
  - **File extensions** (for example `.ts`).
- The **repo folder name is never sent**, at any level. `repo.name` is `null`.
  This narrows L1 as described in `policy/content-level.ts`, which listed it.

## Consequences

- The dashboard cannot group usage by repository. Adding that later needs a
  new ADR.
- The collector needs the catalog (or a local list of known names) to tell
  catalog skills, tools and MCP servers from custom ones. Until one is
  available, every skill, command and subagent name is sent as `custom`, every
  MCP tool is sent as `mcp:custom`, and every tool outside the harness's
  built-in list is sent as `custom`.
- Tool error categories need a fixed list per harness. An unknown error is
  sent as `other`.
- The tables (`FIELD_ALLOWLIST` and `BUILTIN_TOOLS`) live in
  `packages/contracts`, next to the schemas, so both teams review a change to
  what is sent, and the collection notice is generated from `FIELD_ALLOWLIST`.
