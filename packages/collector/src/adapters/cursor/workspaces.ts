import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { parseWorkspaceComposers, parseWorkspaceFolder } from './records.js';
import { workspaceItem } from './store.js';
import { WORKSPACE_COMPOSERS_KEY } from './values.js';

// Real workspace.json files are under 1 kB, and composer lists a few hundred kB.
const MAX_WORKSPACE_JSON_BYTES = 64 * 1024;
const MAX_COMPOSER_LIST_BYTES = 8 * 1024 * 1024;

interface Entry {
  /** Size and modification time of both files, to tell when to read them again. */
  stamp: string;
  name: string | undefined;
  composerIds: readonly string[];
}

/**
 * Workspace folder names for sessions whose own record has none
 * (docs/formats/cursor.md, "Workspaces"). Each `workspaceStorage/<hash>/`
 * names one folder in `workspace.json`, and its `state.vscdb` lists the
 * sessions opened there. A workspace is read again only when one of its two
 * files changed, so a pass costs one `stat` per workspace.
 *
 * Only the folder's name is kept. The path and the session titles stored
 * beside the IDs are dropped where they are parsed.
 */
export class WorkspaceNames {
  private readonly root: string;
  private readonly entries = new Map<string, Entry>();

  constructor(userDir: string) {
    this.root = join(userDir, 'workspaceStorage');
  }

  /**
   * Composer ID to folder name, for every workspace that could be read. One
   * that cannot (mid-write, not a database) keeps what it said last time and
   * counts in `unreadable`.
   */
  load(): { names: ReadonlyMap<string, string>; unreadable: number } {
    const names = new Map<string, string>();
    let unreadable = 0;
    const seen = new Set<string>();
    for (const hash of listDirs(this.root)) {
      seen.add(hash);
      const dir = join(this.root, hash);
      let entry = this.entries.get(hash);
      try {
        const stamp = stampOf(join(dir, 'workspace.json'), join(dir, 'state.vscdb'));
        if (entry?.stamp !== stamp) {
          entry = read(dir, stamp);
          this.entries.set(hash, entry);
        }
      } catch {
        unreadable += 1;
      }
      if (entry?.name === undefined) continue;
      for (const id of entry.composerIds) names.set(id, entry.name);
    }
    for (const hash of this.entries.keys()) if (!seen.has(hash)) this.entries.delete(hash);
    return { names, unreadable };
  }
}

function read(dir: string, stamp: string): Entry {
  const none: Entry = { stamp, name: undefined, composerIds: [] };
  const jsonPath = join(dir, 'workspace.json');
  const dbPath = join(dir, 'state.vscdb');
  // A workspace folder can lack either file, for example one never opened with a chat.
  if (!isFile(jsonPath) || !isFile(dbPath)) return none;
  const json = readFileSync(jsonPath, 'utf8');
  const name = json.length <= MAX_WORKSPACE_JSON_BYTES ? parseWorkspaceFolder(json) : undefined;
  // No folder name, no reason to open the database.
  if (name === undefined) return none;
  const list = workspaceItem(dbPath, WORKSPACE_COMPOSERS_KEY, MAX_COMPOSER_LIST_BYTES);
  return { stamp, name, composerIds: list === undefined ? [] : parseWorkspaceComposers(list) };
}

function stampOf(...paths: string[]): string {
  return paths
    .map((path) => {
      const info = statSync(path, { throwIfNoEntry: false });
      return info === undefined ? '-' : `${String(info.size)}:${String(info.mtimeMs)}`;
    })
    .join('/');
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function listDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    // No workspaceStorage folder: no workspace has been opened.
    return [];
  }
}
