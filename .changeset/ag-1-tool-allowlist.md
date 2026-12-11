---
'@fwcoach/contracts': minor
'@fwcoach/collector': minor
---

Add a per-harness built-in tool list (`BUILTIN_TOOLS`) in contracts and enforce it at L1 in the collector policy (ADR 0015). Built-in tools for the event's harness, cataloged tools, and tools exposed by cataloged MCP servers (`mcp__<server>__<tool>`, `mcp_<server>_<tool>`, `mcp:<server>:<tool>`) are sent by name. Uncataloged MCP tools go out as `mcp:custom`, and other custom tools go out as `custom`. `applyPolicy` accepts either a set of catalog artifact names or a `KnownCatalog` with `names`, `tools` and `mcpServers`.
