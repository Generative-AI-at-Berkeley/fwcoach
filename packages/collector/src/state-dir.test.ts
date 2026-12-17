import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

// AC8: the collector never writes outside stateDir. The collector runs as a
// child process with HOME, TMPDIR and its working directory all inside one
// temp tree, and the test watches that whole tree. Two ways to look, because
// each misses something: fs.watch sees a file that was written and deleted
// again, and the before and after snapshot sees a write the watcher coalesced.

// The child runs in a temp working directory, where a bare `--import tsx`
// would not resolve.
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** Counts uploads and accepts them all, so each pass runs to the end. */
async function ingestStub(): Promise<{ url: string; uploads: () => number }> {
  let uploads = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      uploads++;
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}`, uploads: () => uploads };
}

/** Polls until `done` holds. Throws with `what` after `ms`, so a stall names itself. */
async function until(done: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(50);
  }
}

/** Path to a description of the entry: a file's size and mtime, or just "dir". */
function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    // A directory's mtime moves whenever an entry is added to it, including
    // stateDir itself being created. New entries are caught on their own.
    if (entry.isDirectory()) {
      out.set(path, 'dir');
    } else {
      const stat = statSync(path);
      out.set(path, `${String(stat.size)} ${String(stat.mtimeMs)}`);
    }
  }
  return out;
}

async function writesOutsideStateDir(entry: string, args: string[]): Promise<string[]> {
  // realpath: on macOS the temp dir is behind the /var symlink, and the
  // watcher and readdir must agree on the spelling.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fwcoach-statedir-')));
  const home = join(root, 'home');
  const stateDir = join(home, '.fwcoach');
  const cwd = join(root, 'cwd');
  const tmp = join(root, 'tmp');
  const watched = new Set<string>();
  const watcher = watch(root, { recursive: true }, (_event, name) => {
    if (name !== null) watched.add(join(root, name));
  });
  for (const dir of [home, cwd, tmp]) mkdirSync(dir);
  // FSEvents reports the setup above late. Events arrive in order, so once the
  // marker's own event is in, everything before it can be forgotten. A stream
  // that is still starting can drop the first write, so the marker is
  // rewritten until one is reported.
  const marker = join(root, 'setup-done');
  let writes = 0;
  await until(() => {
    if (writes++ % 10 === 0) writeFileSync(marker, String(writes));
    return watched.has(marker);
  }, 'the watcher to report the setup marker');
  watched.clear();
  const ingest = await ingestStub();
  const before = snapshot(root);

  const child = spawn(
    process.execPath,
    ['--import', tsx, '--conditions=@fwcoach/source', entry, ...args],
    {
      cwd,
      env: {
        HOME: home,
        TMPDIR: tmp,
        // tsx caches compiled files in TMPDIR. That write is the test runner's,
        // not the collector's, so it is turned off rather than allowed.
        TSX_DISABLE_CACHE: '1',
        FWCOACH_INGEST_URL: ingest.url,
        FWCOACH_STATE_DIR: stateDir,
        FWCOACH_FLUSH_INTERVAL_SECONDS: '1',
        FWCOACH_DEV_TOKEN: 'statedir-test-token',
        FWCOACH_LOG_LEVEL: 'error',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const exited = new Promise<number | null>((done) => child.on('exit', done));
  // Every pass uploads at least its heartbeat, so three uploads is three passes.
  await until(
    () => ingest.uploads() >= 3 || child.exitCode !== null,
    'three collector passes',
  ).catch((error: unknown) => {
    child.kill('SIGKILL');
    throw error;
  });
  expect(child.exitCode, stderr).toBeNull();
  child.kill('SIGTERM');
  expect(await exited).toBe(0);
  // FSEvents delivers in batches. Give the last one time to arrive.
  await sleep(500);
  watcher.close();

  const after = snapshot(root);
  const changed = [...after].filter(([path, desc]) => before.get(path) !== desc).map(([p]) => p);
  const removed = [...before.keys()].filter((path) => !after.has(path));
  const touched = new Set([...watched, ...changed, ...removed]);
  // Not vacuous: the collector did write, and the checks saw it.
  expect([...touched].some((path) => path.startsWith(stateDir + sep))).toBe(true);
  return [...touched]
    .filter((path) => path !== stateDir && !path.startsWith(stateDir + sep))
    .map((path) => relative(root, path));
}

describe('the collector writes only inside stateDir', () => {
  it('as `fwcoach run`', async () => {
    const main = fileURLToPath(new URL('main.ts', import.meta.url));
    expect(await writesOutsideStateDir(main, ['run'])).toEqual([]);
  }, 45_000);

  it('with a busy harness, so the buffer fills and cursors move', async () => {
    const busy = fileURLToPath(new URL('../test/soak/busy-collector.ts', import.meta.url));
    expect(await writesOutsideStateDir(busy, [])).toEqual([]);
  }, 45_000);
});
