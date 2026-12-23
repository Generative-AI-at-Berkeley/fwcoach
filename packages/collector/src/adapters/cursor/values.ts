/**
 * Names from Cursor's own storage (docs/formats/cursor.md), and the values
 * this adapter writes into event data. The event values follow the v2 payload
 * examples, as the Claude Code adapter's do. The contracts keep them as
 * strings until Freshworks confirms the full lists.
 */

/** The storage layout in docs/formats/cursor.md, checked on Cursor 3.6.31. */
export const FORMAT = 'state-vscdb-cursorDiskKV';

/** Key prefixes in `cursorDiskKV`. Everything else in the table is never read. */
export const KeyPrefix = {
  Composer: 'composerData:',
  Bubble: 'bubbleId:',
  AgentKv: 'agentKv:',
} as const;

/** The `ItemTable` key in a workspace's `state.vscdb` that lists its sessions. */
export const WORKSPACE_COMPOSERS_KEY = 'composer.composerData';

/** `toolFormerData.status` on a tool bubble. `loading` is a call that has not finished. */
export const ToolStatus = { Completed: 'completed', Error: 'error' } as const;

/** `toolFormerData.name` of the tool that starts a subagent. */
export const SUBAGENT_TOOL = 'task_v2';

/** `toolFormerData.name` of the tool whose line counts are on its `agentKv` result. */
export const EDIT_TOOL = 'edit_file_v2';

/** `content[].type` of a tool result in an `agentKv` message. */
export const TOOL_RESULT_PART = 'tool-result';

/** `_v` values seen on a real install. Others are read the same way and reported. */
export const VERIFIED_COMPOSER_VERSIONS: ReadonlySet<number> = new Set([13, 16]);
export const VERIFIED_BUBBLE_VERSIONS: ReadonlySet<number> = new Set([3]);

/** Sent in place of a name that is not a plain identifier. */
export const UNKNOWN = 'unknown';
