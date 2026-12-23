---
'@fwcoach/collector': minor
'@fwcoach/contracts': minor
---

The daemon loads the catalog file FWCOACH_CATALOG_PATH names (bundled in the package as catalog.json) once at start, so catalog skill, command, subagent, tool and MCP server names go out at L1. inventory_snapshot sends ext.fwcoach.complete_skill_scopes at L1, so skill adoption can clear a removed skill.
