---
'@fwcoach/collector': patch
'@fwcoach/contracts': minor
---

inventory_snapshot review fixes: previous set hash in the event ID, an empty snapshot when the last skill goes, workspace counts only when repos were scanned, detect() no longer scans, capped names and skill lists, one SkillScope constant, and a cursorKey so the inventory never overwrites the session adapter's cursor.
