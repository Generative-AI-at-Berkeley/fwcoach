import { createHash } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

// Runs as the ingest service user against a migrated database (CI's db job).
// The service never deletes a device, so the owner cleans up.
const url = process.env['INGEST_DATABASE_URL'];
const ownerUrl = process.env['DATABASE_URL'];

const DEVICE = 'dev_schema_test';
const sha256 = (value: string) => createHash('sha256').update(value).digest();

describe.runIf(url && ownerUrl)('device schema', () => {
  const pool = new pg.Pool({ connectionString: url });
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  afterAll(async () => {
    await owner.query('delete from app.device where device_id = $1', [DEVICE]);
    await Promise.all([pool.end(), owner.end()]);
  });

  beforeEach(async () => {
    await owner.query('delete from app.device where device_id = $1', [DEVICE]);
    await pool.query('insert into app.device (device_id) values ($1)', [DEVICE]);
  });

  async function issue(token: string, expiresIn: string, issuedAgo = '0 seconds') {
    await pool.query(
      `insert into app.device_credential (credential_sha256, device_id, issued_at, expires_at)
       values ($1, $2, now() - $4::interval, now() + $3::interval)`,
      [sha256(token), DEVICE, expiresIn, issuedAgo],
    );
  }

  // The lookup the upload path will run: one primary key probe on the hash.
  async function validDevice(token: string): Promise<string | undefined> {
    const { rows } = await pool.query<{ device_id: string }>(
      `select device_id from app.device_credential
       where credential_sha256 = $1 and revoked_at is null and expires_at > now()`,
      [sha256(token)],
    );
    return rows[0]?.device_id;
  }

  it('resolves a live credential to its device by hash alone', async () => {
    await issue('token-live', '1 day');
    expect(await validDevice('token-live')).toBe(DEVICE);
    expect(await validDevice('token-unknown')).toBeUndefined();
  });

  it('keeps both credentials valid while rotation overlaps', async () => {
    await issue('token-old', '10 minutes', '1 day');
    await issue('token-new', '1 day');
    expect(await validDevice('token-old')).toBe(DEVICE);
    expect(await validDevice('token-new')).toBe(DEVICE);
  });

  it('rejects an expired or revoked credential', async () => {
    await issue('token-expired', '-1 hour', '1 day');
    await issue('token-revoked', '1 day');
    await pool.query(
      'update app.device_credential set revoked_at = now() where credential_sha256 = $1',
      [sha256('token-revoked')],
    );
    expect(await validDevice('token-expired')).toBeUndefined();
    expect(await validDevice('token-revoked')).toBeUndefined();
  });

  it('stores only 32-byte hashes, never a raw value', async () => {
    await expect(
      pool.query(
        `insert into app.device_credential (credential_sha256, device_id, expires_at)
         values (convert_to('raw-token', 'UTF8'), $1, now() + interval '1 day')`,
        [DEVICE],
      ),
    ).rejects.toThrow(/device_credential_sha256_length/);
  });

  it('refuses a credential that expires before it is issued', async () => {
    await expect(issue('token-backwards', '-1 hour')).rejects.toThrow(
      /device_credential_expires_after_issue/,
    );
  });

  it('refuses a credential for an unknown device', async () => {
    await expect(
      pool.query(
        `insert into app.device_credential (credential_sha256, device_id, expires_at)
         values ($1, 'dev_does_not_exist', now() + interval '1 day')`,
        [sha256('token-orphan')],
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('drops the credentials when the device is deleted', async () => {
    await issue('token-cascade', '1 day');
    await owner.query('delete from app.device where device_id = $1', [DEVICE]);
    const { rowCount } = await pool.query(
      'select 1 from app.device_credential where credential_sha256 = $1',
      [sha256('token-cascade')],
    );
    expect(rowCount).toBe(0);
  });

  it('refuses last_seen_at before first_seen_at', async () => {
    await expect(
      pool.query(
        `update app.device set last_seen_at = first_seen_at - interval '1 hour' where device_id = $1`,
        [DEVICE],
      ),
    ).rejects.toThrow(/device_seen_in_order/);
  });
});
