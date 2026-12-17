/**
 * pnpm --filter @fwcoach/collector soak: the AC7 resource soak. Runs the
 * collector daemon (busy-collector.ts) as a child process against a local
 * ingest stub, samples the child, and checks its budget: under 1% average
 * CPU, under 160 MB peak RSS, no wakeups more often than the flush interval.
 * Exits 1 when the budget is missed. macOS only: it reads `ps`, the
 * kernel's per-process wakeup counters (rusage.py) and `/usr/bin/time -l`.
 *
 * RSS is judged on the collector's lifetime peak, which the kernel reports
 * when it exits. A pass peaks for well under a second, so the `ps` samples
 * see only the RSS between passes. Both are reported.
 *
 *   --minutes   how long to run (default 60)
 *   --interval  flush interval in seconds (default: the collector's own, 300)
 *   --sample    seconds between samples (default 5)
 *
 * Writes samples.csv, passes.txt, the collector's log and summary.txt to a
 * fresh directory under the system temp dir, and prints its path.
 */
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import { decodeBatch, OTLP_LOGS_PATH, OtlpLogsRequest } from '@fwcoach/contracts';

import { CollectorConfig } from '../../src/config.js';

const run = promisify(execFile);

const BUDGET = { cpuPercent: 1, rssMb: 160 };

/**
 * Node flags the collector runs with. The launch agent wrapper
 * (packaging/launch-agent.sh) must pass the same ones, as arguments to node:
 * NODE_OPTIONS refuses some of them. RSS after passes of 6000 events:
 *
 * --jitless             interpreter only. Without it RSS is 20 MB higher:
 *                       compiled code and the optimizing compilers' working
 *                       memory, which a pass is too short to repay. No
 *                       WebAssembly, so no fetch (src/upload/post.ts).
 * --optimize-for-size   keeps the V8 heap near its live size. Without it RSS
 *                       is 134 MB after one pass and 229 MB after eight.
 * --no-memory-reducer   V8's memory reducer otherwise wakes an idle collector
 *                       every 5 s, forever, without collecting anything.
 * --expose-gc           so the daemon can do the reducer's job itself at the
 *                       end of each pass (src/daemon.ts), 8 MB lower between
 *                       passes.
 */
const COLLECTOR_FLAGS = ['--jitless', '--optimize-for-size', '--no-memory-reducer', '--expose-gc'];

const say = (line = ''): void => {
  process.stdout.write(`${line}\n`);
};

const { values } = parseArgs({
  options: {
    minutes: { type: 'string', default: '60' },
    interval: { type: 'string' },
    sample: { type: 'string', default: '5' },
  },
});
const minutes = Number(values.minutes);
const intervalSeconds = CollectorConfig.shape.flushIntervalSeconds.parse(values.interval);
const sampleSeconds = Number(values.sample);

const work = mkdtempSync(join(tmpdir(), 'fwcoach-soak-'));
const stateDir = join(work, 'state');
mkdirSync(stateDir);

// Stands in for ingest. Decodes every request so a collector bug that sends
// bad records shows up here rather than as a quiet pass.
const received = { requests: 0, records: 0, bad: 0 };
const ingest = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    if (req.url !== OTLP_LOGS_PATH) {
      res.writeHead(404).end();
      return;
    }
    const records = decodeBatch(
      OtlpLogsRequest.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))),
    );
    received.requests++;
    received.records += records.length;
    received.bad += records.filter((r) => !r.ok).length;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});
await new Promise<void>((done) => ingest.listen(0, '127.0.0.1', done));
const { port } = ingest.address() as AddressInfo;

const started = performance.now();
const elapsed = () => (performance.now() - started) / 1000;
// Plain node with the collector's flags, so the child runs the built dist/ the
// way it ships. Under `/usr/bin/time -l`, which prints the kernel's maximum
// resident set size for the collector when it exits; node has no way to read
// a child's rusage. busy-collector.ts explains why its types are stripped here.
// From the package folder, so its imports resolve the collector by name. Its
// environment is built here, not inherited, so nothing from the shell running
// the soak changes what is measured.
const child = spawn(
  '/usr/bin/time',
  ['-l', process.execPath, ...COLLECTOR_FLAGS, '--input-type=module'],
  {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: {
      FWCOACH_INGEST_URL: `http://127.0.0.1:${String(port)}`,
      FWCOACH_STATE_DIR: stateDir,
      FWCOACH_FLUSH_INTERVAL_SECONDS: String(intervalSeconds),
      FWCOACH_DEV_TOKEN: 'soak-token',
      FWCOACH_LOG_LEVEL: 'warn',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  },
);
if (child.pid === undefined) throw new Error('The collector did not start. Check collector.log.');
// Listened for from the start, in case the collector exits early. 'close'
// waits for stdio to end, so by then time's report is in stderrTail.
const closed = once(child, 'close');
const pid = await collectorPid(child.pid);
child.stdin.end(
  stripTypeScriptTypes(readFileSync(new URL('busy-collector.ts', import.meta.url), 'utf8')),
);

child.stderr.pipe(createWriteStream(join(work, 'collector.log')));
// time's report comes last on stderr, so only the tail is kept.
let stderrTail = '';
child.stderr.on('data', (chunk: Buffer) => {
  stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
});

const passes: number[] = [];
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk: string) => {
  for (const line of chunk.split('\n')) {
    if (!line.startsWith('pass ')) continue;
    passes.push(elapsed());
    appendFileSync(join(work, 'passes.txt'), `${elapsed().toFixed(1)} ${line}\n`);
  }
});
const running = () => child.exitCode === null && child.signalCode === null;

/** The node process `time` forked. Signals go to it: `time` does not pass them on. */
async function collectorPid(timePid: number): Promise<number> {
  for (let tries = 0; tries < 50; tries++) {
    const found = await run('pgrep', ['-P', String(timePid)]).catch(() => ({ stdout: '' }));
    const pid = Number.parseInt(found.stdout, 10);
    if (Number.isInteger(pid)) return pid;
    await sleep(100);
  }
  throw new Error('The collector did not start under /usr/bin/time. Check collector.log.');
}

/** A value `time -l` reports, in bytes, such as "maximum resident set size". */
function timeReport(name: string): number {
  const match = new RegExp(`(\\d+)\\s+${name}`).exec(stderrTail);
  if (match === null) {
    throw new Error(`/usr/bin/time did not report the collector's ${name}. Check collector.log.`);
  }
  return Number(match[1]);
}

interface Sample {
  t: number;
  cpuSeconds: number;
  rssKb: number;
  footprintBytes: number;
  wakeups: number;
}

/** `ps` prints CPU time as [hh:]mm:ss.cc. */
function seconds(cputime: string): number {
  return cputime.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

async function sample(): Promise<Sample> {
  const t = elapsed();
  const ps = await run('ps', ['-o', 'rss=,time=', '-p', String(pid)]);
  const [rss = '', time = ''] = ps.stdout.trim().split(/\s+/);
  const ru = await run('python3', [
    fileURLToPath(new URL('rusage.py', import.meta.url)),
    String(pid),
  ]);
  const [idle = 0, interrupt = 0, footprint = 0] = ru.stdout.trim().split(' ').map(Number);
  return {
    t,
    cpuSeconds: seconds(time),
    rssKb: Number(rss),
    footprintBytes: footprint,
    wakeups: idle + interrupt,
  };
}

say(
  `Soak: ${String(minutes)} min, flush every ${String(intervalSeconds)} s, collector pid ${String(pid)}`,
);
say(`Output: ${work}`);
writeFileSync(join(work, 'samples.csv'), 't_s,cpu_s,rss_kb,footprint_bytes,wakeups\n');
const samples: Sample[] = [];
const end = minutes * 60;
while (elapsed() < end && running()) {
  await sleep(Math.min(sampleSeconds, end - elapsed()) * 1000);
  if (!running()) break;
  const s = await sample();
  samples.push(s);
  appendFileSync(
    join(work, 'samples.csv'),
    [s.t.toFixed(1), s.cpuSeconds, s.rssKb, s.footprintBytes, s.wakeups].join(',') + '\n',
  );
}
if (running()) process.kill(pid, 'SIGTERM');
await closed;
ingest.close();

const last = samples.at(-1);
if (last === undefined) throw new Error('No samples taken. Check collector.log, or run longer.');

// A pass (collect, buffer, upload) wakes the process a handful of times over
// the next few seconds: worker threads, sockets closing, garbage collection.
// Those belong to the pass. A wakeup in a window that starts more than
// PASS_TAIL_SECONDS after the latest pass is the process waking on its own
// between passes, which is what the budget forbids. Only meaningful when the
// flush interval is longer than the tail, as the 300 s default is.
const PASS_TAIL_SECONDS = 60;
let betweenPasses = 0;
let previous = { t: 0, wakeups: 0 };
for (const s of samples) {
  const latestPass = Math.max(0, ...passes.filter((p) => p <= s.t));
  if (previous.t - latestPass > PASS_TAIL_SECONDS) betweenPasses += s.wakeups - previous.wakeups;
  previous = s;
}
const intervals = last.t / intervalSeconds;
const cpuPercent = (last.cpuSeconds / last.t) * 100;
const MB = 1024 * 1024;
const sampledRssMb = Math.max(...samples.map((s) => s.rssKb)) / 1024;
const peakRssMb = timeReport('maximum resident set size') / MB;
const sampledFootprintMb = Math.max(...samples.map((s) => s.footprintBytes)) / MB;
const peakFootprintMb = timeReport('peak memory footprint') / MB;
const checks = [
  ['Average CPU', `${cpuPercent.toFixed(3)} %`, '< 1 %', cpuPercent < BUDGET.cpuPercent],
  ['Peak RSS', `${peakRssMb.toFixed(1)} MB`, '< 160 MB', peakRssMb < BUDGET.rssMb],
  ['Wakeups between passes', String(betweenPasses), '0', betweenPasses === 0],
] as const;
const lines = [
  `Ran ${(last.t / 60).toFixed(1)} min, ${String(samples.length)} samples, flush interval ${String(intervalSeconds)} s.`,
  `Daemon passes: ${String(passes.length)}. Ingest got ${String(received.requests)} requests, ${String(received.records)} records, ${String(received.bad)} bad.`,
  `Kernel wakeups (idle + interrupt): ${String(last.wakeups)} total, ${(last.wakeups / intervals).toFixed(1)} per flush interval.`,
  `RSS: ${peakRssMb.toFixed(1)} MB peak, ${sampledRssMb.toFixed(1)} MB max in the ps samples every ${String(sampleSeconds)} s, nearly all between passes.`,
  `Physical footprint (Activity Monitor's Memory): ${peakFootprintMb.toFixed(1)} MB peak, ${sampledFootprintMb.toFixed(1)} MB max in the samples.`,
  '',
  `${'Metric'.padEnd(26)}${'Measured'.padEnd(12)}${'Budget'.padEnd(10)}Result`,
  ...checks.map(
    ([name, measured, budget, ok]) =>
      `${name.padEnd(26)}${measured.padEnd(12)}${budget.padEnd(10)}${ok ? 'pass' : 'FAIL'}`,
  ),
];
writeFileSync(join(work, 'summary.txt'), `${lines.join('\n')}\n`);
say();
for (const line of lines) say(line);
process.exitCode = checks.every(([, , , ok]) => ok) && received.bad === 0 ? 0 : 1;
