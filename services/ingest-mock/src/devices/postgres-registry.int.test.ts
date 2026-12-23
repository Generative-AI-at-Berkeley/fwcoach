import { randomBytes } from 'node:crypto';

import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { sha256 } from './credential.js';
import { PostgresDeviceRegistry } from './postgres-registry.js';

// Runs as the ingest service user against a migrated database (CI's db job).
// The owner stands in for what the service may not do: delete a device, map
// it to an engineer, or move its first_seen_at.
const url = process.env['INGEST_DATABASE_URL'];
const ownerUrl = process.env['DATABASE_URL'];
const policy = { ttlSeconds: 86_400, overlapSeconds: 900 };

describe.runIf(url && ownerUrl)('PostgresDeviceRegistry', () => {
  const pool = new pg.Pool({ connectionString: url });
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  const registry = new PostgresDeviceRegistry(pool, policy);
  const devices: string[] = [];
  // Real time: the table's checks compare against the clock the rows carry.
  const now = () => new Date();
  // A fresh registration credential per test, so reruns never collide.
  const registration = () => sha256(`jamf-${randomBytes(8).toString('hex')}`);

  afterAll(async () => {
    await owner.query('delete from app.device where device_id = any($1)', [devices]);
    await Promise.all([pool.end(), owner.end()]);
  });

  async function register(hash = registration()) {
    const result = await registry.register(hash, now());
    devices.push(result.deviceId);
    return result;
  }

  async function credentialRows(deviceId: string) {
    const { rows } = await pool.query<{
      credential_sha256: Buffer;
      expires_at: Date;
      revoked_at: Date | null;
    }>(
      `select credential_sha256, expires_at, revoked_at from app.device_credential
       where device_id = $1 order by issued_at, expires_at`,
      [deviceId],
    );
    return rows;
  }

  it('stores hashes only, never a token', async () => {
    const hash = registration();
    const { deviceId, credential } = await register(hash);
    const { rows } = await pool.query<{ row: string }>(
      `select d::text || c::text as row from app.device d
       join app.device_credential c using (device_id) where device_id = $1`,
      [deviceId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.row).not.toContain(credential.token);
    expect(rows[0]?.row).not.toContain(credential.token.split('.')[1]);
    const [stored] = await credentialRows(deviceId);
    expect(stored?.credential_sha256).toEqual(credential.sha256);
    expect(stored?.expires_at).toEqual(credential.expiresAt);
  });

  it('maps a registration credential to one device, even when two registrations race', async () => {
    const hash = registration();
    const [a, b] = await Promise.all([register(hash), register(hash)]);
    expect(a.deviceId).toBe(b.deviceId);
    const again = await register(hash);
    expect(again.deviceId).toBe(a.deviceId);
    const { rows } = await pool.query('select 1 from app.device where registration_sha256 = $1', [
      hash,
    ]);
    expect(rows).toHaveLength(1);
  });

  it('revokes live credentials on re-registration', async () => {
    const hash = registration();
    const first = await register(hash);
    await register(hash);
    expect(await registry.rotate(first.credential.sha256, now())).toBeNull();
    const rows = await credentialRows(first.deviceId);
    expect(rows.filter((r) => r.revoked_at === null)).toHaveLength(1);
  });

  it('rotates to a new credential and cuts the old one to the overlap', async () => {
    const { deviceId, credential } = await register();
    const at = now();
    const next = await registry.rotate(credential.sha256, at);
    expect(next).not.toBeNull();
    const rows = await credentialRows(deviceId);
    const old = rows.find((r) => r.credential_sha256.equals(credential.sha256));
    expect(old?.expires_at.getTime()).toBe(at.getTime() + policy.overlapSeconds * 1000);
    expect(rows.find((r) => r.credential_sha256.equals(next!.sha256))?.revoked_at).toBeNull();
  });

  it('refuses an unknown, expired or revoked credential', async () => {
    expect(await registry.rotate(sha256('never-issued'), now())).toBeNull();
    const { credential } = await register();
    const afterExpiry = new Date(credential.expiresAt.getTime() + 1000);
    expect(await registry.rotate(credential.sha256, afterExpiry)).toBeNull();
    await pool.query(
      'update app.device_credential set revoked_at = now() where credential_sha256 = $1',
      [credential.sha256],
    );
    expect(await registry.rotate(credential.sha256, now())).toBeNull();
  });

  it('ends the old credential at the overlap even when two rotations race', async () => {
    const { deviceId, credential } = await register();
    const results = await Promise.all([
      registry.rotate(credential.sha256, now()),
      registry.rotate(credential.sha256, now()),
    ]);
    // Both may succeed inside the overlap, but the old credential ends once.
    expect(results.every((r) => r !== null)).toBe(true);
    const old = (await credentialRows(deviceId)).find((r) =>
      r.credential_sha256.equals(credential.sha256),
    );
    expect(old!.expires_at.getTime()).toBeLessThanOrEqual(
      Date.now() + policy.overlapSeconds * 1000,
    );
  });

  it('authenticates a live credential to its device and engineer', async () => {
    const { deviceId, credential } = await register();
    await owner.query("update app.device set engineer_id = 'E-REG-1' where device_id = $1", [
      deviceId,
    ]);
    expect(await registry.authenticate(credential.sha256, now())).toEqual({
      deviceId,
      engineerId: 'E-REG-1',
    });
    expect(await registry.authenticate(sha256('never-issued'), now())).toBeNull();
    const afterExpiry = new Date(credential.expiresAt.getTime() + 1000);
    expect(await registry.authenticate(credential.sha256, afterExpiry)).toBeNull();
  });

  it('authenticates a rotated-away credential until the overlap ends', async () => {
    const { deviceId, credential } = await register();
    const at = now();
    await registry.rotate(credential.sha256, at);
    const inside = new Date(at.getTime() + (policy.overlapSeconds - 1) * 1000);
    const after = new Date(at.getTime() + policy.overlapSeconds * 1000);
    expect((await registry.authenticate(credential.sha256, inside))?.deviceId).toBe(deviceId);
    expect(await registry.authenticate(credential.sha256, after)).toBeNull();
  });

  it('moves last_seen_at forward, at most once a minute', async () => {
    const { deviceId, credential } = await register();
    await owner.query(
      `update app.device set first_seen_at = now() - interval '1 day',
         last_seen_at = now() - interval '1 hour' where device_id = $1`,
      [deviceId],
    );
    const lastSeen = async () =>
      (
        await pool.query<{ last_seen_at: Date }>(
          'select last_seen_at from app.device where device_id = $1',
          [deviceId],
        )
      ).rows[0]?.last_seen_at;

    const at = now();
    await registry.authenticate(credential.sha256, at);
    expect(await lastSeen()).toEqual(at);
    await registry.authenticate(credential.sha256, new Date(at.getTime() + 30_000));
    expect(await lastSeen()).toEqual(at);
  });
});
