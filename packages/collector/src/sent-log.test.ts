import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { eventId, TelemetryEvent, wrap } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { createLogger } from './logger.js';
import { parseDuration, recordSent, SENT_LOG_FILE, SentLog } from './sent-log.js';
import type { Uploader, UploadOutcome } from './upload/uploader.js';

const silent = createLogger('silent');
const fixture = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(
      createRequire(import.meta.url).resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'),
      'utf8',
    ),
  ),
);
const event = (n: number, msg = 'session started'): TelemetryEvent => ({
  ...fixture,
  event_id: eventId('sent-log-test', n),
  msg,
});
const freshDir = () => mkdtempSync(join(tmpdir(), 'fwcoach-sent-'));
const answering = (outcome: UploadOutcome): Uploader => ({
  upload: () => Promise.resolve(outcome),
});
const DAY = 24 * 60 * 60 * 1000;
const longAgo = new Date(0);

describe('recordSent', () => {
  it('records the batches ingest accepted, fully or in part, and nothing else', async () => {
    const log = new SentLog(freshDir());
    const outcomes: UploadOutcome[] = [
      { kind: 'accepted' },
      { kind: 'retryable', reason: 'HTTP 503' },
      { kind: 'partial', rejectedCount: 1, errorMessage: 'record 0: bad' },
      { kind: 'rejected_request', reason: 'HTTP 400' },
    ];

    for (const [n, outcome] of outcomes.entries()) {
      await recordSent(answering(outcome), log, silent).upload([event(n)]);
    }

    expect(log.read(longAgo)).toEqual([wrap(event(0)), wrap(event(2))]);
  });

  it('keeps the accepted outcome when the log cannot be written', async () => {
    const notADir = join(freshDir(), 'file');
    writeFileSync(notADir, '');
    const uploader = recordSent(answering({ kind: 'accepted' }), new SentLog(notADir), silent);

    expect(await uploader.upload([event(0)])).toEqual({ kind: 'accepted' });
  });
});

describe('SentLog', () => {
  it('is readable by its owner only', () => {
    const stateDir = freshDir();
    new SentLog(stateDir).append([event(0)]);
    expect(statSync(join(stateDir, SENT_LOG_FILE)).mode & 0o777).toBe(0o600);
  });

  it('reads only what was sent since the given time', () => {
    let now = new Date('2026-12-01T00:00:00Z');
    const log = new SentLog(freshDir(), () => now);
    log.append([event(0, 'two days ago')]);
    now = new Date(now.getTime() + 2 * DAY);
    log.append([event(1, 'now')]);

    const lastDay = log.read(new Date(now.getTime() - DAY));

    expect(lastDay.map((m) => m.payload.msg)).toEqual(['now']);
  });

  it('reads nothing sent more than 7 days ago', () => {
    let now = new Date('2026-12-01T00:00:00Z');
    const log = new SentLog(freshDir(), () => now);
    log.append([event(0, 'eight days ago')]);
    now = new Date(now.getTime() + 8 * DAY);
    log.append([event(1, 'now')]);

    expect(log.read(longAgo).map((m) => m.payload.msg)).toEqual(['now']);
  });

  it('reads only the newest 10 MB', () => {
    const stateDir = freshDir();
    const log = new SentLog(stateDir);
    const big = 'x'.repeat(1024 * 1024);
    for (let n = 0; n < 11; n++) log.append([event(n, `${String(n)} ${big}`)]);

    const kept = log.read(longAgo).map((m) => m.payload.msg.split(' ')[0]);

    expect(kept).toEqual(['2', '3', '4', '5', '6', '7', '8', '9', '10']);
  });

  it('appends to the file instead of rewriting it', () => {
    const stateDir = freshDir();
    const log = new SentLog(stateDir);
    log.append([event(0)]);
    const before = statSync(join(stateDir, SENT_LOG_FILE));

    log.append([event(1)]);

    const after = statSync(join(stateDir, SENT_LOG_FILE));
    expect(after.ino).toBe(before.ino);
    expect(after.size).toBeGreaterThan(before.size);
  });

  it('compacts to the newest 10 MB of the last 7 days once the file passes 20 MB', () => {
    const stateDir = freshDir();
    const now = new Date('2026-12-10T00:00:00Z');
    const line = (n: number, sentAt: Date) =>
      `${JSON.stringify({ sent_at: sentAt.toISOString(), message: wrap(event(n, `${String(n)} ${'x'.repeat(1024 * 1024)}`)) })}\n`;
    // The last 10 MB holds entries 12 to 21. Of those, 12 to 14 are past 7 days.
    const seeded = [];
    for (let n = 0; n <= 14; n++) seeded.push(line(n, new Date(now.getTime() - 8 * DAY)));
    for (let n = 15; n <= 20; n++) seeded.push(line(n, new Date(now.getTime() - DAY)));
    writeFileSync(join(stateDir, SENT_LOG_FILE), seeded.join(''), { mode: 0o600 });
    const log = new SentLog(stateDir, () => now);

    log.append([event(21, '21 now')]);

    const file = statSync(join(stateDir, SENT_LOG_FILE));
    expect(file.size).toBeLessThanOrEqual(10 * 1024 * 1024);
    expect(file.mode & 0o777).toBe(0o600);
    const kept = readFileSync(join(stateDir, SENT_LOG_FILE), 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => (JSON.parse(l) as { message: { payload: { msg: string } } }).message.payload.msg)
      .map((msg) => msg.split(' ')[0]);
    expect(kept).toEqual(['15', '16', '17', '18', '19', '20', '21']);
    expect(readdirSync(stateDir)).toEqual([SENT_LOG_FILE]);
  });

  it('reads nothing and creates nothing before anything was sent', () => {
    const stateDir = freshDir();
    expect(new SentLog(stateDir).read(longAgo)).toEqual([]);
    expect(readdirSync(stateDir)).toEqual([]);
  });
});

describe('parseDuration', () => {
  it.each([
    ['30m', 30 * 60 * 1000],
    ['24h', DAY],
    ['7d', 7 * DAY],
  ])('reads %s', (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(['24', 'h', '-1h', '1.5h', '2w', ''])('refuses %j with the accepted forms', (text) => {
    expect(() => parseDuration(text)).toThrow(/like 30m, 24h or 7d/);
  });
});
