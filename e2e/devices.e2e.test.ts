import { createHash, randomUUID } from 'node:crypto';

import {
  DEVICE_CREDENTIAL_PATH,
  DEVICE_REGISTER_PATH,
  DeviceCredentialRotation,
  DeviceRegistration,
  OTLP_LOGS_PATH,
} from '@fwcoach/contracts';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * The device flow over HTTP against the compose stack's ingest-mock, as the
 * collector (AG-1) will call it. The Postgres checks run when the mock keeps
 * devices there, which is whenever it stores events there.
 */
const ingestUrl = process.env['INGEST_URL'] ?? 'http://localhost:4318';
// The owner: the ingest login cannot read events back, and the API's sees
// only a caller's own rows (row-level security).
const dbUrl = process.env['DATABASE_URL'];

const call = (path: string, token: string) =>
  fetch(`${ingestUrl}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}',
  });

async function storesInPostgres(): Promise<boolean> {
  const res = await fetch(`${ingestUrl}/readyz`);
  if (!res.ok) return false;
  return ((await res.json()) as { store?: string }).store === 'postgres';
}
const stored = dbUrl !== undefined && (await storesInPostgres());

// A registration credential of its own per run, so reruns get a new device.
const registration = `e2e-registration-${randomUUID()}`;

describe('device flow', () => {
  it('registers, re-registers to the same device, and rotates', async () => {
    const first = DeviceRegistration.parse(
      await (await call(DEVICE_REGISTER_PATH, registration)).json(),
    );
    const again = DeviceRegistration.parse(
      await (await call(DEVICE_REGISTER_PATH, registration)).json(),
    );
    expect(again.device_id).toBe(first.device_id);

    // The first credential was revoked by registering again.
    expect((await call(DEVICE_CREDENTIAL_PATH, first.credential)).status).toBe(401);
    const rotated = await call(DEVICE_CREDENTIAL_PATH, again.credential);
    expect(rotated.status).toBe(200);
    DeviceCredentialRotation.parse(await rotated.json());
  });

  it('answers 401 to rotate or upload with a credential it never issued', async () => {
    const unknown = `never-issued-${randomUUID()}`;
    expect((await call(DEVICE_CREDENTIAL_PATH, unknown)).status).toBe(401);
    expect((await call(OTLP_LOGS_PATH, unknown)).status).toBe(401);
  });

  describe.runIf(stored)('in Postgres', () => {
    const pool = new pg.Pool({ connectionString: dbUrl });
    afterAll(() => pool.end());

    it('keeps one device per registration credential, by hash', async () => {
      const hash = createHash('sha256').update(registration).digest();
      const { rows } = await pool.query<{ credentials: string }>(
        `select count(c.*)::text as credentials from app.device d
         join app.device_credential c using (device_id)
         where d.registration_sha256 = $1 group by d.device_id`,
        [hash],
      );
      expect(rows).toEqual([{ credentials: '3' }]);
    });
  });
});
