import { randomUUID } from 'node:crypto';

import { api, EventType, Harness } from '@fwcoach/contracts';
import { parseProblem } from '@fwcoach/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { createPool, withCaller } from '../db.js';
import { compareVersionsDescending, readFleetHealth } from './fleet-health.js';

const adminUrl = process.env['DATABASE_URL'];
const apiUrl = process.env['APP_DATABASE_URL'];

const HOUR = 3_600_000;
// Fleet health is read as of NOW, a fixed moment 260 days back, so "silent
// for 25 hours" does not depend on when the test runs. Other test files
// write uploads at the real current time, which is after NOW, so this file
// never sees them. 260 days also keeps the events below off the days the
// rollup tests rebuild.
const NOW = new Date(Math.floor(Date.now() / HOUR) * HOUR - 260 * 24 * HOUR);
const hoursBefore = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
const day = (date: Date) => date.toISOString().slice(0, 10);
const range = { from: day(hoursBefore(5 * 24)), to: day(new Date(NOW.getTime() + 24 * HOUR)) };

const run = randomUUID().slice(0, 8);
const id = (name: string) => `synthetic-${name}-${run}`;
const admin = { engineerId: id('admin'), roles: ['engineer', 'platform_admin'] as const };

// Owner names are chosen so the expected order is by name, not by device ID
// and not by how long the device has been silent.
const devices = [
  {
    device: id('dev-1'),
    owner: id('zed'),
    name: `Zed Synthetic ${run}`,
    silentHours: 25,
    version: '1.9.0',
  },
  {
    device: id('dev-2'),
    owner: id('amy'),
    name: `Amy Synthetic ${run}`,
    silentHours: 96,
    version: '1.10.0',
  },
  {
    device: id('dev-3'),
    owner: id('bea'),
    name: `Bea Synthetic ${run}`,
    silentHours: 1,
    version: '1.10.0',
  },
  {
    device: id('dev-4'),
    owner: id('gone'),
    name: `Gone Synthetic ${run}`,
    silentHours: 30,
    version: '1.9.0',
    departed: true,
  },
  { device: id('dev-5'), owner: null, name: null, silentHours: 30, version: null },
];

// The directory tables (app.engineer) arrive with BE-2. Without them the
// route answers 503 and nothing below can be seeded.
async function directoryInstalled(): Promise<boolean> {
  if (!adminUrl) return false;
  const probe = new pg.Client({ connectionString: adminUrl });
  await probe.connect();
  try {
    const { rows } = await probe.query<{ ready: boolean }>(
      "select to_regclass('app.engineer') is not null as ready",
    );
    return rows[0]?.ready === true;
  } finally {
    await probe.end();
  }
}
const directory = await directoryInstalled();

describe.runIf(adminUrl && apiUrl && !directory)('fleet health without a directory', () => {
  const pool = createPool(apiUrl ?? '');
  const app = buildApp({ pool, authMode: 'local', logger: false });
  beforeAll(() => app.ready());
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('answers an admin with a 503 problem and a non-admin with 403', async () => {
    const asAdmin = await app.inject({
      url: '/v1/fleet/health',
      headers: { 'x-dev-engineer': admin.engineerId, 'x-dev-roles': 'platform_admin' },
    });
    expect(asAdmin.statusCode).toBe(503);
    parseProblem(asAdmin);
    const asEngineer = await app.inject({
      url: '/v1/fleet/health',
      headers: { 'x-dev-engineer': admin.engineerId },
    });
    expect(asEngineer.statusCode).toBe(403);
    parseProblem(asEngineer);
  });
});

describe.runIf(adminUrl && apiUrl && directory)('fleet health', () => {
  const owner = new pg.Pool({ connectionString: adminUrl });
  const pool = createPool(apiUrl ?? '');
  const app = buildApp({ pool, authMode: 'local', logger: false });
  const read = () =>
    withCaller(pool, { ...admin, roles: [...admin.roles] }, (client) =>
      readFleetHealth(client, range, NOW),
    );
  let before: api.FleetHealth;
  let after: api.FleetHealth;

  beforeAll(async () => {
    await app.ready();
    await owner.query('select app.ensure_ingest_log_partitions($1::date, 2)', [range.from]);
    await owner.query('select app.ensure_event_partitions($1::date, 2)', [range.from]);
    before = await read();

    await owner.query('insert into app.org_unit (id, name) values ($1, $2)', [
      id('unit'),
      'Synthetic unit',
    ]);
    for (const d of devices) {
      if (d.owner !== null) {
        await owner.query(
          `insert into app.engineer (employee_id, work_email, display_name, department_id, departed_at)
           values ($1, $2, $3, $4, $5)`,
          [
            d.owner,
            `${d.owner}@example.com`,
            d.name,
            id('unit'),
            d.departed ? hoursBefore(48) : null,
          ],
        );
      }
      await owner.query(
        'insert into app.device (device_id, engineer_id, first_seen_at, last_seen_at) values ($1, $2, $3, $3)',
        [d.device, d.owner, hoursBefore(200)],
      );
      // An older upload first, so "last seen" has to pick the newest one.
      for (const hours of [d.silentHours + 20, d.silentHours]) {
        await owner.query(
          `insert into app.ingest_batch (device_id, agent_version, received_at, records, accepted, duplicates, rejected)
           values ($1, $2, $3, 10, 7, 2, 1)`,
          [d.device, hours === d.silentHours ? d.version : '1.0.0', hoursBefore(hours)],
        );
      }
    }

    // Three rejections on one batch: two of one reason, one of another.
    const received = hoursBefore(3);
    const batch = randomUUID();
    const client = await owner.connect();
    try {
      await client.query('begin');
      await client.query(
        `insert into app.ingest_batch (id, device_id, agent_version, received_at, records, accepted, duplicates, rejected)
         values ($1, $2, '1.10.0', $3, 3, 0, 0, 3)`,
        [batch, id('dev-3'), received],
      );
      for (const [index, reason] of ['invalid_schema', 'invalid_schema', 'too_large'].entries()) {
        await client.query(
          `insert into app.ingest_rejection (batch_id, received_at, device_id, record_index, reason, payload_sha256)
           values ($1, $2, $3, $4, $5, decode(repeat('ab', 32), 'hex'))`,
          [batch, received, id('dev-3'), index, reason],
        );
      }
      await client.query('commit');
    } finally {
      client.release();
    }

    // Two heartbeats that evicted events, one harness event from another device.
    const event = (device: string, harness: string, type: string, payload: object) =>
      owner.query(
        `insert into app.event (msg_id, occurred_at, device_id, harness, event_type, payload)
         values ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), hoursBefore(2), device, harness, type, payload],
      );
    await event(id('dev-3'), 'fwcoach', EventType.DaemonHeartbeat, {
      data: { buffer: { evicted: 4 } },
    });
    await event(id('dev-3'), 'fwcoach', EventType.DaemonHeartbeat, {
      data: { buffer: { evicted: 6 } },
    });
    await event(id('dev-3'), Harness.ClaudeCode, EventType.SessionStart, {});

    // dev-1's only credential runs out in 3 days. dev-2 rotated: the old one
    // is nearly out, the new one is not, so dev-2 needs no warning.
    const credential = (device: string, expiresInHours: number) =>
      owner.query(
        `insert into app.device_credential (credential_sha256, device_id, issued_at, expires_at)
         values (sha256($1::bytea), $2, $3, $4)`,
        [
          Buffer.from(randomUUID()),
          device,
          hoursBefore(500),
          new Date(NOW.getTime() + expiresInHours * HOUR),
        ],
      );
    await credential(id('dev-1'), 72);
    await credential(id('dev-2'), 24);
    await credential(id('dev-2'), 24 * 60);

    after = await read();
  });

  afterAll(async () => {
    // ingest_rejection is append-only, so its rows and their batch stay. The
    // run ID keeps them apart from the next run's.
    await owner.query('delete from app.event where device_id like $1', [`%-${run}`]);
    await owner.query('delete from app.device where device_id like $1', [`%-${run}`]);
    await owner.query('delete from app.engineer where employee_id like $1', [`%-${run}`]);
    await owner.query('delete from app.org_unit where id = $1', [id('unit')]);
    await app.close();
    await Promise.all([owner.end(), pool.end()]);
  });

  const mine = (list: api.FleetDevice[] | undefined) =>
    (list ?? []).filter((d) => d.deviceId.endsWith(run));

  it('flags a device silent for 25 hours, and lists silent devices by owner name', () => {
    expect(mine(after.silentDevices).map((d) => d.owner.name)).toEqual([
      `Amy Synthetic ${run}`,
      `Zed Synthetic ${run}`,
    ]);
    expect(mine(after.silentDevices)[1]).toEqual({
      deviceId: id('dev-1'),
      owner: { id: id('zed'), name: `Zed Synthetic ${run}` },
      agentVersion: '1.9.0',
      lastSeenAt: hoursBefore(25).toISOString(),
    });
  });

  it('calls a device quiet only after three days', () => {
    expect(mine(after.quietDevices).map((d) => d.deviceId)).toEqual([id('dev-2')]);
  });

  it('counts every device but the departed owner, and counts the unowned one without listing it', () => {
    const delta = (key: keyof api.FleetHealth['devices']) =>
      (after.devices[key] ?? 0) - (before.devices[key] ?? 0);
    expect(delta('total')).toBe(4);
    expect(delta('reportingLastDay')).toBe(1);
    expect(delta('silent')).toBe(3);
    expect(delta('quiet')).toBe(1);
    expect(delta('unassigned')).toBe(1);
  });

  it('shows rejection counts by reason', () => {
    const count = (health: api.FleetHealth, reason: string) =>
      health.rejections.find((r) => r.reason === reason)?.count ?? 0;
    expect(count(after, 'invalid_schema') - count(before, 'invalid_schema')).toBe(2);
    expect(count(after, 'too_large') - count(before, 'too_large')).toBe(1);
  });

  it('adds up uploads per day', () => {
    const total = (
      health: api.FleetHealth,
      key: 'batches' | 'accepted' | 'duplicates' | 'rejected',
    ) => health.uploads.reduce((sum, row) => sum + row[key], 0);
    // Five devices with two uploads each (7 accepted, 2 duplicates, 1
    // rejected), plus the batch of three rejections.
    expect(total(after, 'batches') - total(before, 'batches')).toBe(11);
    expect(total(after, 'accepted') - total(before, 'accepted')).toBe(70);
    expect(total(after, 'duplicates') - total(before, 'duplicates')).toBe(20);
    expect(total(after, 'rejected') - total(before, 'rejected')).toBe(13);
    for (const row of after.uploads) {
      expect(row.day >= range.from && row.day < range.to).toBe(true);
    }
    // The day NOW falls in is not over, so it is never the last finished day.
    expect(after.dataThrough).not.toBeNull();
    expect((after.dataThrough ?? '') < day(NOW)).toBe(true);
  });

  it('sums buffer evictions from heartbeats, and counts harness devices without the collector', () => {
    expect((after.bufferEvictions ?? 0) - (before.bufferEvictions ?? 0)).toBe(10);
    const claude = (health: api.FleetHealth) =>
      health.harnesses.find((h) => h.harness === Harness.ClaudeCode)?.devices ?? 0;
    expect(claude(after) - claude(before)).toBe(1);
    expect(after.harnesses.map((h) => h.harness)).not.toContain('fwcoach');
  });

  it('warns about a credential that is running out, but not one that was rotated', () => {
    expect((after.credentialsExpiring ?? 0) - (before.credentialsExpiring ?? 0)).toBe(1);
  });

  it('lists collector versions newest first', () => {
    const versions = after.agentVersions.map((v) => v.version);
    expect(versions).toEqual([...versions].sort(compareVersionsDescending));
    expect(versions.indexOf('1.10.0')).toBeLessThan(versions.indexOf('1.9.0'));
  });

  it('answers a non-admin with 403, whatever else they ask for', async () => {
    for (const roles of [undefined, 'manager', 'engineer']) {
      const res = await app.inject({
        url: '/v1/fleet/health',
        headers: { 'x-dev-engineer': id('zed'), ...(roles ? { 'x-dev-roles': roles } : {}) },
      });
      expect(res.statusCode).toBe(403);
      parseProblem(res);
    }
  });

  it('serves an admin the contract, for the default range and a given one', async () => {
    const headers = { 'x-dev-engineer': admin.engineerId, 'x-dev-roles': 'platform_admin' };
    const byDefault = await app.inject({ url: '/v1/fleet/health', headers });
    expect(byDefault.statusCode).toBe(200);
    const parsed = api.FleetHealth.parse(byDefault.json());
    expect(parsed.range.to > parsed.range.from).toBe(true);

    const given = await app.inject({
      url: `/v1/fleet/health?from=${range.from}&to=${range.to}`,
      headers,
    });
    expect(api.FleetHealth.parse(given.json()).range).toEqual(range);
  });

  it.each(['from=2026-12-08&to=2026-12-01', 'from=2026-12-01', 'from=yesterday&to=today'])(
    'answers the range %s with a 400 problem',
    async (query) => {
      const res = await app.inject({
        url: `/v1/fleet/health?${query}`,
        headers: { 'x-dev-engineer': admin.engineerId, 'x-dev-roles': 'platform_admin' },
      });
      expect(res.statusCode).toBe(400);
      parseProblem(res);
    },
  );
});
