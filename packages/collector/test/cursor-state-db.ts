import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Builds a synthetic Cursor `state.vscdb` for tests, in the layout of
 * docs/formats/cursor.md. Nothing here comes from a real session: IDs are
 * made up, and every field that holds content on a real machine holds a
 * string with CANARY in it, so a test can check that none of it gets out.
 *
 * The database is built at test time. No binary is committed.
 */

/** Appears in every content field. An observation that contains it is a privacy bug. */
export const CANARY = 'CANARY';

const CANARY_PATH = `/home/dev/${CANARY}-dir/example-repo/src/${CANARY}-file.ts`;
const CANARY_TEXT = `${CANARY} prompt or response text`;

/** A UUID-shaped ID that is obviously not a real one. */
export function fakeId(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

export interface ComposerFields {
  /** Bubble IDs in order. Empty makes a draft. */
  bubbles?: string[];
  version?: number;
  createdAt?: number;
  model?: string;
  loopCount?: number;
  /** Adds a workspace whose folder is `example-repo`. */
  workspace?: boolean;
  subagentOf?: { parent: string; root?: string };
  /** Extra keys, for layouts the adapter does not know. */
  extra?: Record<string, unknown>;
}

export interface ToolFields {
  name: string;
  status: string;
  toolCallId: string;
  subagent?: { type: string; model: string; status: string };
}

export interface BubbleFields {
  /** 1 is the user, 2 is the assistant. */
  type?: number;
  version?: number;
  createdAt?: string;
  tokens?: { inputTokens: number; outputTokens: number };
  tool?: ToolFields;
}

export class CursorStateFixture {
  readonly path: string;
  private readonly db: DatabaseSync;

  /** `userDir` is the Cursor user folder the adapter is pointed at. */
  constructor(userDir: string) {
    const dir = join(userDir, 'globalStorage');
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, 'state.vscdb');
    this.db = new DatabaseSync(this.path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
      CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    `);
  }

  close(): void {
    this.db.close();
  }

  /** Runs SQL as Cursor would, for tests that need a lock, a vacuum or another schema. */
  exec(sql: string): void {
    this.db.exec(sql);
  }

  /** Writes one row. A string is stored as text and bytes as a blob, as Cursor does. */
  put(key: string, value: string | Uint8Array): number {
    const done = this.db
      .prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
      .run(key, value);
    return Number(done.lastInsertRowid);
  }

  remove(key: string): void {
    this.db.prepare('DELETE FROM cursorDiskKV WHERE key = ?').run(key);
  }

  composer(composerId: string, fields: ComposerFields = {}): number {
    const bubbles = fields.bubbles ?? [];
    return this.put(
      `composerData:${composerId}`,
      JSON.stringify({
        _v: fields.version ?? 16,
        composerId,
        name: `${CANARY} session title`,
        subtitle: CANARY_TEXT,
        text: CANARY_TEXT,
        richText: JSON.stringify({ root: { text: CANARY_TEXT } }),
        fullConversationHeadersOnly: bubbles.map((bubbleId) => ({ bubbleId, type: 2 })),
        conversationMap: {},
        status: 'completed',
        createdAt: fields.createdAt ?? Date.UTC(2026, 9, 7, 11, 40, 0),
        modelConfig: { modelName: fields.model ?? 'default', maxMode: false },
        stopHookLoopCount: fields.loopCount ?? 0,
        usageData: {},
        totalLinesAdded: 7,
        totalLinesRemoved: 2,
        unifiedMode: 'agent',
        ...(fields.workspace === true && {
          workspaceIdentifier: {
            id: 'synthetic-workspace',
            uri: { fsPath: `/home/dev/${CANARY}-dir/example-repo`, scheme: 'file' },
          },
        }),
        ...(fields.subagentOf && {
          subagentInfo: {
            subagentType: 3,
            subagentTypeName: 'explore',
            parentComposerId: fields.subagentOf.parent,
            rootParentConversationId: fields.subagentOf.root ?? fields.subagentOf.parent,
            toolCallId: 'tool_synthetic',
          },
        }),
        ...fields.extra,
      }),
    );
  }

  bubble(composerId: string, bubbleId: string, fields: BubbleFields = {}): number {
    const tool = fields.tool;
    return this.put(
      `bubbleId:${composerId}:${bubbleId}`,
      JSON.stringify({
        _v: fields.version ?? 3,
        bubbleId,
        type: fields.type ?? 2,
        createdAt: fields.createdAt ?? '2026-10-07T11:40:19.000Z',
        text: CANARY_TEXT,
        richText: CANARY_TEXT,
        thinking: { text: CANARY_TEXT },
        codeBlocks: [{ uri: { path: CANARY_PATH }, content: CANARY_TEXT }],
        relevantFiles: [CANARY_PATH],
        tokenCount: fields.tokens ?? { inputTokens: 0, outputTokens: 0 },
        requestId: '',
        ...(tool && {
          toolFormerData: {
            tool: 38,
            toolIndex: 0,
            modelCallId: 'synthetic-model-call',
            toolCallId: tool.toolCallId,
            status: tool.status,
            name: tool.name,
            rawArgs: JSON.stringify({ path: CANARY_PATH, contents: CANARY_TEXT }),
            params: JSON.stringify({
              relativeWorkspacePath: CANARY_PATH,
              prompt: CANARY_TEXT,
              description: CANARY_TEXT,
              ...(tool.subagent && {
                subagentType: tool.subagent.type,
                model: tool.subagent.model,
              }),
            }),
            result: JSON.stringify({ afterContentId: `${CANARY}-content-id` }),
            error: CANARY_TEXT,
            additionalData: tool.subagent
              ? { status: tool.subagent.status, subagentComposerId: fakeId(0xfff) }
              : {},
          },
        }),
      }),
    );
  }

  /** An `agentKv` tool result message, stored as bytes under its content hash. */
  toolResult(toolCallId: string, success: Record<string, unknown>): number {
    const message = JSON.stringify({
      role: 'tool',
      id: toolCallId,
      content: [{ type: 'tool-result', toolCallId, toolName: 'Write', result: CANARY_TEXT }],
      providerOptions: {
        cursor: {
          highLevelToolCallResult: {
            isError: false,
            output: {
              success: {
                path: CANARY_PATH,
                diffString: CANARY_TEXT,
                beforeFullFileContent: CANARY_TEXT,
                afterFullFileContent: CANARY_TEXT,
                ...success,
              },
            },
          },
        },
      },
    });
    return this.blob(Buffer.from(message));
  }

  /** An `agentKv` row that is not JSON, like most of the real ones. */
  binaryBlob(seed: number): number {
    return this.blob(Buffer.from([0x0a, 0x24, seed & 0xff, (seed >> 8) & 0xff, 0x12, 0x00]));
  }

  private blob(bytes: Buffer): number {
    return this.put(`agentKv:blob:${createHash('sha256').update(bytes).digest('hex')}`, bytes);
  }
}

/**
 * One `workspaceStorage/<hash>/` folder: `workspace.json` naming the folder
 * (or a multi-root `.code-workspace` file) and a `state.vscdb` whose
 * `composer.composerData` lists the sessions opened in it.
 */
export function writeWorkspace(
  userDir: string,
  hash: string,
  target: { folder: string } | { workspace: string },
  composerIds: string[],
): void {
  const dir = join(userDir, 'workspaceStorage', hash);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workspace.json'), JSON.stringify(target));
  const db = new DatabaseSync(join(dir, 'state.vscdb'));
  db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  const composerData = {
    allComposers: composerIds.map((composerId) => ({
      type: 'head',
      composerId,
      name: `${CANARY} session title`,
      subtitle: CANARY_TEXT,
    })),
    selectedComposerIds: composerIds,
  };
  const insert = db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)');
  insert.run('composer.composerData', JSON.stringify(composerData));
  insert.run('workbench.panel.chat', `${CANARY} other state`);
  db.close();
}
