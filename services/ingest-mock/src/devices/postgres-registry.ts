import type pg from 'pg';

import { isUnavailable } from '../store/postgres-store.js';
import { StoreUnavailableError } from '../store/types.js';
import { issueCredential, newDeviceId, type IssuedCredential } from './credential.js';
import {
  overlapEnd,
  type AuthenticatedDevice,
  type CredentialPolicy,
  type DeviceRegistry,
  type Registered,
} from './registry.js';

// One statement finds or creates the device, so two registrations racing on
// the same credential end on the same row. The update is a no-op that makes
// `returning` give back the existing row on conflict.
const UPSERT_DEVICE = `
  insert into app.device (device_id, registration_sha256, first_seen_at, last_seen_at)
  values ($1, $2, $3, $3)
  on conflict (registration_sha256) do update set registration_sha256 = excluded.registration_sha256
  returning device_id`;

const REVOKE_LIVE = `
  update app.device_credential set revoked_at = $2
  where device_id = $1 and revoked_at is null and expires_at > $2`;

const INSERT_CREDENTIAL = `
  insert into app.device_credential (credential_sha256, device_id, issued_at, expires_at)
  values ($1, $2, $3, $4)`;

// Locks the row so two rotations with the same credential cannot both shorten
// it from its original expiry and both succeed past the overlap.
const LIVE_FOR_UPDATE = `
  select device_id, expires_at from app.device_credential
  where credential_sha256 = $1 and revoked_at is null and expires_at > $2
  for update`;

// One primary key probe on the hash, then the device row. last_seen_at only
// moves forward, and at most once a minute, so a device's concurrent uploads
// do not queue on its row; fleet health needs minutes, not milliseconds.
const AUTHENTICATE = `
  with live as (
    select device_id from app.device_credential
    where credential_sha256 = $1 and revoked_at is null and expires_at > $2
  ), seen as (
    update app.device d set last_seen_at = $2
    from live
    where d.device_id = live.device_id and d.last_seen_at < $2 - interval '1 minute'
  )
  select d.device_id, d.engineer_id from app.device d join live using (device_id)`;

const SHORTEN = `update app.device_credential set expires_at = $2 where credential_sha256 = $1`;

export class PostgresDeviceRegistry implements DeviceRegistry {
  constructor(
    private readonly pool: pg.Pool,
    private readonly policy: CredentialPolicy,
  ) {}

  register(registrationSha256: Buffer, now: Date): Promise<Registered> {
    return this.transaction(async (client) => {
      const { rows } = await client.query<{ device_id: string }>(UPSERT_DEVICE, [
        newDeviceId(),
        registrationSha256,
        now,
      ]);
      const deviceId = rows[0]?.device_id;
      if (deviceId === undefined) throw new Error('device upsert returned no row');
      await client.query(REVOKE_LIVE, [deviceId, now]);
      return { deviceId, credential: await this.issue(client, deviceId, now) };
    });
  }

  rotate(credentialSha256: Buffer, now: Date): Promise<IssuedCredential | null> {
    return this.transaction(async (client) => {
      const { rows } = await client.query<{ device_id: string; expires_at: Date }>(
        LIVE_FOR_UPDATE,
        [credentialSha256, now],
      );
      const current = rows[0];
      if (!current) return null;
      await client.query(SHORTEN, [
        credentialSha256,
        overlapEnd(current.expires_at, now, this.policy.overlapSeconds),
      ]);
      return this.issue(client, current.device_id, now);
    });
  }

  async authenticate(credentialSha256: Buffer, now: Date): Promise<AuthenticatedDevice | null> {
    let rows;
    try {
      ({ rows } = await this.pool.query<{ device_id: string; engineer_id: string | null }>(
        AUTHENTICATE,
        [credentialSha256, now],
      ));
    } catch (err) {
      throw isUnavailable(err) ? new StoreUnavailableError({ cause: err }) : err;
    }
    const row = rows[0];
    return row ? { deviceId: row.device_id, engineerId: row.engineer_id } : null;
  }

  private async issue(client: pg.PoolClient, deviceId: string, now: Date) {
    const credential = issueCredential(deviceId, now, this.policy.ttlSeconds);
    await client.query(INSERT_CREDENTIAL, [
      credential.sha256,
      deviceId,
      credential.issuedAt,
      credential.expiresAt,
    ]);
    return credential;
  }

  private async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    let client: pg.PoolClient;
    try {
      client = await this.pool.connect();
    } catch (err) {
      throw isUnavailable(err) ? new StoreUnavailableError({ cause: err }) : err;
    }
    try {
      await client.query('begin');
      const result = await work(client);
      await client.query('commit');
      return result;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw isUnavailable(err) ? new StoreUnavailableError({ cause: err }) : err;
    } finally {
      client.release();
    }
  }
}
