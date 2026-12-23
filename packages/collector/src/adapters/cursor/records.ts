import { SUBAGENT_TOOL, TOOL_RESULT_PART } from './values.js';

/**
 * Cursor's records are untyped JSON that mixes what we read with prompt text,
 * file paths and file content. Each parser here picks out the fields in
 * docs/formats/cursor.md by name and returns only those, so nothing else can
 * reach an observation. A field of the wrong type is left out, never guessed.
 */

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// Composer and bubble IDs become event ID parts and session IDs.
const SAFE_ID = /^[\w-]{1,128}$/;
// Some composer IDs are two such IDs joined by a newline.
const ID_SEPARATOR = '\n';
// A tool call ID is only ever compared, never sent, so any short string will do.
const MAX_JOIN_KEY = 256;
// Tool, model and subagent type names. Anything else could be free text.
const SAFE_NAME = /^[\w.:-]{1,128}$/;
// The largest value a Date holds, in milliseconds either side of the epoch.
const MAX_DATE_MS = 8.64e15;

export const safeId = (v: unknown): string | undefined =>
  typeof v === 'string' && SAFE_ID.test(v) ? v : undefined;

/**
 * A composer ID as it may be sent: the ID itself, or its parts joined by `:`
 * when Cursor joined them by a newline. Undefined for anything else.
 */
export function sendableId(raw: string): string | undefined {
  const parts = raw.split(ID_SEPARATOR);
  return parts.length <= 2 && parts.every((part) => SAFE_ID.test(part))
    ? parts.join(':')
    : undefined;
}

const joinKey = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_JOIN_KEY ? v : undefined;
const safeName = (v: unknown): string | undefined =>
  typeof v === 'string' && SAFE_NAME.test(v) ? v : undefined;
const count = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;

function parseObject(text: string): Json | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** One session, from `composerData:<composerId>`. */
export interface ComposerRecord {
  version: number | undefined;
  /** RFC 3339, from `createdAt` in Unix milliseconds. */
  createdAt: string | undefined;
  /** False on a draft: a composer no prompt was ever sent from. */
  started: boolean;
  /** Bubbles are inline in the record, which is the layout before `bubbleId:` rows. */
  legacyInline: boolean;
  model: string | undefined;
  loopCount: number | undefined;
  /** Workspace folder name. Never the path. */
  repoName: string | undefined;
  /** The session a subagent run rolls into: the root of a nested run. */
  parent: string | undefined;
}

export function parseComposer(text: string): ComposerRecord | undefined {
  const rec = parseObject(text);
  if (rec === undefined) return undefined;
  const headers = rec['fullConversationHeadersOnly'];
  const started = Array.isArray(headers) && headers.length > 0;
  const inlineMap = rec['conversationMap'];
  const inlineList = rec['conversation'];
  const modelConfig = isObject(rec['modelConfig']) ? rec['modelConfig'] : {};
  const subagent = isObject(rec['subagentInfo']) ? rec['subagentInfo'] : {};
  return {
    version: count(rec['_v']),
    createdAt: fromMillis(rec['createdAt']),
    started,
    legacyInline:
      !started &&
      ((isObject(inlineMap) && Object.keys(inlineMap).length > 0) ||
        (Array.isArray(inlineList) && inlineList.length > 0)),
    model: safeName(modelConfig['modelName']),
    loopCount: count(rec['stopHookLoopCount']),
    repoName: folderName(rec['workspaceIdentifier']),
    parent: safeId(subagent['rootParentConversationId']) ?? safeId(subagent['parentComposerId']),
  };
}

function fromMillis(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_DATE_MS) {
    return undefined;
  }
  return new Date(value).toISOString();
}

/** The last segment of the workspace path. The rest of the path is dropped here. */
function folderName(workspace: unknown): string | undefined {
  const uri = isObject(workspace) ? workspace['uri'] : undefined;
  const path = isObject(uri) ? uri['fsPath'] : undefined;
  if (typeof path !== 'string') return undefined;
  return path.split(/[\\/]/).findLast((segment) => segment.length > 0);
}

/**
 * The folder name of a `workspaceStorage/<hash>/workspace.json`, from its
 * `folder` URI. A multi-root workspace has `workspace` instead, which names a
 * `.code-workspace` file and not one repository, so it gets no name.
 */
export function parseWorkspaceFolder(text: string): string | undefined {
  const folder = parseObject(text)?.['folder'];
  if (typeof folder !== 'string') return undefined;
  try {
    // Only the path's last segment is kept. A remote URI's host goes with the rest.
    const last = new URL(folder).pathname.split('/').findLast((segment) => segment.length > 0);
    return last === undefined ? undefined : decodeURIComponent(last);
  } catch {
    return undefined;
  }
}

/** Session IDs from a workspace's `composer.composerData`. Titles beside them are never read. */
export function parseWorkspaceComposers(text: string): string[] {
  const all = parseObject(text)?.['allComposers'];
  if (!Array.isArray(all)) return [];
  return all.flatMap((entry: unknown) => {
    const id = isObject(entry) ? safeId(entry['composerId']) : undefined;
    return id === undefined ? [] : [id];
  });
}

/** A tool call on a bubble, from `toolFormerData`. */
export interface ToolCall {
  /** Undefined when the name is not a plain identifier. */
  name: string | undefined;
  status: string | undefined;
  /** The join key to `agentKv`. Never sent. */
  toolCallId: string | undefined;
  /** Only on the subagent tool. */
  subagent:
    { type: string | undefined; model: string | undefined; status: string | undefined } | undefined;
}

/** One message or tool call, from `bubbleId:<composerId>:<bubbleId>`. */
export interface BubbleRecord {
  version: number | undefined;
  /** RFC 3339. */
  createdAt: string | undefined;
  /** Set only when Cursor recorded a count above 0. Both 0 is its default, not a measurement. */
  tokens: { input: number; output: number } | undefined;
  tool: ToolCall | undefined;
}

export function parseBubble(text: string): BubbleRecord | undefined {
  const rec = parseObject(text);
  if (rec === undefined) return undefined;
  const created = rec['createdAt'];
  const createdMs = typeof created === 'string' ? Date.parse(created) : Number.NaN;
  return {
    version: count(rec['_v']),
    createdAt: Number.isNaN(createdMs) ? undefined : new Date(createdMs).toISOString(),
    tokens: tokenCount(rec['tokenCount']),
    tool: isObject(rec['toolFormerData']) ? toolCall(rec['toolFormerData']) : undefined,
  };
}

function tokenCount(value: unknown): BubbleRecord['tokens'] {
  if (!isObject(value)) return undefined;
  const input = count(value['inputTokens']);
  const output = count(value['outputTokens']);
  if (input === undefined || output === undefined) return undefined;
  return input > 0 || output > 0 ? { input, output } : undefined;
}

function toolCall(tool: Json): ToolCall {
  const name = safeName(tool['name']);
  return {
    name,
    status: safeName(tool['status']),
    toolCallId: joinKey(tool['toolCallId']),
    subagent: name === SUBAGENT_TOOL ? subagentCall(tool) : undefined,
  };
}

/**
 * `params` is JSON text that also holds the subagent's prompt. Only the type
 * and model names are taken, and only when they are plain identifiers.
 */
function subagentCall(tool: Json): ToolCall['subagent'] {
  const params = typeof tool['params'] === 'string' ? (parseObject(tool['params']) ?? {}) : {};
  const extra = isObject(tool['additionalData']) ? tool['additionalData'] : {};
  return {
    type: safeName(params['subagentType']),
    model: safeName(params['model']),
    status: safeName(extra['status']),
  };
}

/** What an `agentKv` tool result adds to the bubble with the same tool call ID. */
export interface ToolResult {
  linesAdded: number | undefined;
  linesRemoved: number | undefined;
  durationMs: number | undefined;
}

/**
 * The tool call ID and measurements of one `agentKv` tool result message.
 * The same object holds the file path, the diff and the file's content before
 * and after. None of them is read.
 */
export function parseToolResult(
  text: string,
): { toolCallId: string; result: ToolResult } | undefined {
  const rec = parseObject(text);
  if (rec === undefined || !Array.isArray(rec['content'])) return undefined;
  const parts = rec['content'].filter(
    (part): part is Json => isObject(part) && part['type'] === TOOL_RESULT_PART,
  );
  // The measurements sit on the message, not the part. With two results in
  // one message there is no telling whose they are.
  if (parts.length !== 1) return undefined;
  const toolCallId = joinKey(parts[0]?.['toolCallId']);
  const options = isObject(rec['providerOptions']) ? rec['providerOptions']['cursor'] : undefined;
  const high = isObject(options) ? options['highLevelToolCallResult'] : undefined;
  const output = isObject(high) ? high['output'] : undefined;
  const success = isObject(output) ? output['success'] : undefined;
  if (toolCallId === undefined || !isObject(success)) return undefined;
  const result = {
    linesAdded: count(success['linesAdded']),
    linesRemoved: count(success['linesRemoved']),
    durationMs: digits(success['durationMs']),
  };
  return Object.values(result).some((v) => v !== undefined) ? { toolCallId, result } : undefined;
}

// Cursor writes a subagent's duration as a string of digits.
function digits(value: unknown): number | undefined {
  if (typeof value === 'number') return count(value);
  return typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : undefined;
}
