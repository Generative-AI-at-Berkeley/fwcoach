// Chaos test for AG-1 acceptance criterion 1: SIGKILL the collector at random
// points during collect and flush, restart it, and check the server ends with
// every event exactly once.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  decodeBatch,
  EventType,
  OTLP_LOGS_PATH,
  OtlpLogsRequest,
  type TelemetryEvent,
} from '@fwcoach/contracts';

import { COLLECTOR_FLAGS } from '../collector-flags.js';
import { appendLines, expectedEventId } from './source.js';

/** Where in a life the collector is killed. */
export const KillPoint = {
  /** After the adapter starts a pass, plus jitter: collect, append, cursor save or the heartbeat. */
  Collect: 'collect',
  /** A batch reached the server, which dies before storing it. */
  BeforeStore: 'flush_before_store',
  /** The server stored the batch, the collector dies before the response, so it never acks. */
  AfterStore: 'flush_after_store',
  /** The response was sent, the collector dies after jitter: during the ack or the next batch. */
  AfterResponse: 'flush_after_response',
} as const;
export type KillPoint = (typeof KillPoint)[keyof typeof KillPoint];

export interface ChaosOptions {
  kills: number;
  seed: number;
  /** Empty directory for the collector's state and the source file. */
  workDir: string;
}

export interface ChaosReport {
  seed: number;
  kills: number;
  durationMs: number;
  /** Lines written to the source, so events the server must hold. */
  expected: number;
  /** Source events the server stored. */
  stored: number;
  /** Expected events the server does not have. */
  lost: number;
  /** Stored events beyond the first for the same source line. */
  duplicates: number;
  /** Stored events that are neither expected nor a heartbeat. */
  unexpected: number;
  /** Records the server received for a msg_id it already had. De-duplication absorbed them. */
  redeliveries: number;
  /** Redelivered source events whose content differed from the stored copy. */
  conflicting: number;
  /** Records the server could not decode. */
  rejected: number;
  heartbeats: number;
  killsAt: Record<KillPoint, number>;
  /** Lives whose planned kill point never came, killed after a timeout instead. */
  timeoutKills: number;
}

const CHILD = fileURLToPath(new URL('./collector.ts', import.meta.url));
const LIFE_TIMEOUT_MS = 15_000;
const FINAL_TIMEOUT_MS = 60_000;
/**
 * Spread of the delay after a collect marker. Measured on a laptop, the append
 * and cursor save of a first pass end 5 to 15 ms after the marker, and the
 * heartbeat a little later.
 */
const COLLECT_JITTER_MS = 15;
const RESPONSE_JITTER_MS = 10;

interface Life {
  child: ChildProcess;
  point: KillPoint | null;
  jitterMs: number;
  killed: boolean;
}

export async function runChaos({ kills, seed, workDir }: ChaosOptions): Promise<ChaosReport> {
  const started = Date.now();
  const random = mulberry32(seed);
  const stateDir = join(workDir, 'state');
  const sourcePath = join(workDir, 'source.jsonl');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(sourcePath, '');

  const killsAt: Record<KillPoint, number> = {
    [KillPoint.Collect]: 0,
    [KillPoint.BeforeStore]: 0,
    [KillPoint.AfterStore]: 0,
    [KillPoint.AfterResponse]: 0,
  };
  let lines = 0;
  let timeoutKills = 0;
  let current: Life | null = null;

  const kill = (life: Life) => {
    if (life.killed) return;
    life.killed = true;
    life.child.kill('SIGKILL');
    if (life.point !== null) killsAt[life.point]++;
  };

  const server = await startServer((store, res) => {
    const life = current;
    const point = life !== null && !life.killed ? life.point : null;
    if (life === null || point === null || point === KillPoint.Collect) {
      store();
      res.end('{}');
    } else if (point === KillPoint.BeforeStore) {
      kill(life);
      res.destroy();
    } else if (point === KillPoint.AfterStore) {
      store();
      kill(life);
      res.destroy();
    } else {
      store();
      res.end('{}');
      setTimeout(() => {
        kill(life);
      }, life.jitterMs);
    }
  });

  const points = Object.values(KillPoint);
  try {
    for (let n = 0; n < kills; n++) {
      const before = randomInt(random, 0, 50);
      appendLines(sourcePath, lines, before);
      lines += before;
      // Every draw happens here, so the schedule depends on the seed alone, not on timing.
      const point = points[randomInt(random, 0, points.length - 1)] ?? KillPoint.Collect;
      const jitterMs =
        random() * (point === KillPoint.Collect ? COLLECT_JITTER_MS : RESPONSE_JITTER_MS);
      const growth = randomInt(random, 0, 5);
      const life: Life = {
        child: spawnCollector(server.url, stateDir, sourcePath),
        point,
        jitterMs,
        killed: false,
      };
      current = life;
      let collects = 0;
      onLine(life.child, () => {
        if (++collects > 1 || life.point !== KillPoint.Collect) return;
        // The source grows while the pass reads it.
        appendLines(sourcePath, lines, growth);
        lines += growth;
        setTimeout(() => {
          kill(life);
        }, life.jitterMs);
      });
      const timeout = setTimeout(() => {
        timeoutKills++;
        life.point = null;
        kill(life);
      }, LIFE_TIMEOUT_MS);
      const exit = await exited(life.child);
      clearTimeout(timeout);
      if (exit.signal !== 'SIGKILL') {
        throw new Error(
          `Collector exited on its own in life ${n} (${describeExit(exit)}). Its stderr:\n${exit.stderr}`,
        );
      }
    }

    // The source stops growing. The second collect marker means the first
    // pass read to the end and its flush finished.
    current = null;
    const final = spawnCollector(server.url, stateDir, sourcePath);
    let collects = 0;
    onLine(final, () => {
      if (++collects === 2) final.kill('SIGTERM');
    });
    const timeout = setTimeout(() => final.kill('SIGKILL'), FINAL_TIMEOUT_MS);
    const exit = await exited(final);
    clearTimeout(timeout);
    if (exit.code !== 0) {
      throw new Error(
        `Final collector run did not finish cleanly (${describeExit(exit)}). Its stderr:\n${exit.stderr}`,
      );
    }
  } finally {
    current?.child.kill('SIGKILL');
    await server.close();
  }

  return {
    seed,
    kills,
    durationMs: Date.now() - started,
    ...tally(server, lines),
    killsAt,
    timeoutKills,
  };
}

/** What went wrong, empty when the server holds every event exactly once. */
export function failures(report: ChaosReport): string[] {
  const counts = {
    lost: report.lost,
    duplicates: report.duplicates,
    unexpected: report.unexpected,
    conflicting: report.conflicting,
    rejected: report.rejected,
  };
  return Object.entries(counts).flatMap(([name, count]) => (count > 0 ? [`${count} ${name}`] : []));
}

type Tally = Pick<
  ChaosReport,
  | 'expected'
  | 'stored'
  | 'lost'
  | 'duplicates'
  | 'unexpected'
  | 'redeliveries'
  | 'conflicting'
  | 'rejected'
  | 'heartbeats'
>;

function tally(server: Server, lines: number): Tally {
  const expected = new Set(Array.from({ length: lines }, (_, n) => expectedEventId(n)));
  const perSession = new Map<string | null, number>();
  let stored = 0;
  let unexpected = 0;
  let heartbeats = 0;
  for (const [msgId, event] of server.stored) {
    if (event.event_type === EventType.DaemonHeartbeat) {
      heartbeats++;
      continue;
    }
    stored++;
    if (!expected.has(msgId)) unexpected++;
    perSession.set(event.session.session_id, (perSession.get(event.session.session_id) ?? 0) + 1);
  }
  let duplicates = 0;
  for (const count of perSession.values()) duplicates += count - 1;
  let lost = 0;
  for (const id of expected) if (!server.stored.has(id)) lost++;
  return {
    expected: expected.size,
    stored,
    lost,
    duplicates,
    unexpected,
    redeliveries: server.redeliveries,
    conflicting: server.conflicting,
    rejected: server.rejected,
    heartbeats,
  };
}

interface Server {
  url: string;
  /** By msg_id. Like the mock's MemoryEventStore, the first copy wins. */
  stored: Map<string, TelemetryEvent>;
  redeliveries: number;
  conflicting: number;
  rejected: number;
  close(): Promise<void>;
}

/**
 * A minimal ingest that de-duplicates on msg_id and counts every record it
 * receives. `handle` decides when the batch is stored and whether the
 * collector gets a response, which is where flush kills happen.
 */
async function startServer(
  handle: (store: () => void, res: ServerResponse) => void,
): Promise<Server> {
  const server: Server = {
    url: '',
    stored: new Map(),
    redeliveries: 0,
    conflicting: 0,
    rejected: 0,
    close: () => Promise.resolve(),
  };
  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      if (req.url !== OTLP_LOGS_PATH) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const decoded = decodeBatch(OtlpLogsRequest.parse(JSON.parse(body)));
      handle(() => {
        for (const record of decoded) {
          if (!record.ok) {
            server.rejected++;
            continue;
          }
          const { msg_id, payload } = record.message;
          const first = server.stored.get(msg_id);
          if (first === undefined) {
            server.stored.set(msg_id, payload);
            continue;
          }
          server.redeliveries++;
          // A heartbeat rebuilt after a kill between its append and saving
          // its sequence reuses the ID with fresh counters, so only source
          // events must match.
          if (payload.event_type !== EventType.DaemonHeartbeat && !sameEvent(first, payload)) {
            server.conflicting++;
          }
        }
      }, res);
    });
  });
  await new Promise<void>((ready) => http.listen(0, '127.0.0.1', ready));
  server.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  server.close = () =>
    new Promise((done) => {
      http.closeAllConnections();
      http.close(() => {
        done();
      });
    });
  return server;
}

/** Equal apart from sent_at, which is the only field allowed to change on a resend. */
function sameEvent(a: TelemetryEvent, b: TelemetryEvent): boolean {
  return JSON.stringify({ ...a, sent_at: null }) === JSON.stringify({ ...b, sent_at: null });
}

function spawnCollector(url: string, stateDir: string, sourcePath: string): ChildProcess {
  return spawn(
    process.execPath,
    [
      ...COLLECTOR_FLAGS,
      '--import',
      'tsx',
      '--conditions=@fwcoach/source',
      CHILD,
      url,
      stateDir,
      sourcePath,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

/** Calls `onMarker` for every line the child writes to stdout. */
function onLine(child: ChildProcess, onMarker: () => void): void {
  let partial = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop() ?? '';
    for (let i = 0; i < lines.length; i++) onMarker();
  });
}

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

function exited(child: ChildProcess): Promise<Exit> {
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => (stderr += chunk));
  return new Promise((done) =>
    child.on('exit', (code, signal) => {
      done({ code, signal, stderr });
    }),
  );
}

const describeExit = (exit: Exit) =>
  exit.signal === null ? `exit code ${String(exit.code)}` : `signal ${exit.signal}`;

/** Small seeded PRNG, so a run's kill schedule can be replayed from its seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const randomInt = (random: () => number, min: number, max: number) =>
  min + Math.floor(random() * (max - min + 1));
