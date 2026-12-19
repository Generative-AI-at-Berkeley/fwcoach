---
'@fwcoach/contracts': patch
---

The Cursor built-in tool list includes the IDs the IDE records (`edit_file_v2`, `read_file_v2`, `run_terminal_command_v2`, `task_v2`). Since #109 those went out as `custom` at L1, so Cursor IDE tool usage could not be told apart.
