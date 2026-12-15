import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  DeviceCredentialRotation,
  DeviceRegistration,
  encodeBatch,
  TelemetryEvent,
} from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { MemoryEventStore } from '../store/memory-store.js';
import { StoreUnavailableError } from '../store/types.js';
import { bearer, issueCredential, sha256 } from './credential.js';
import { MemoryDeviceRegistry } from './memory-registry.js';
import type { DeviceRegistry } from './registry.js';

const policy = { ttlSeconds: 86_400, overlapSeconds: 900 };
const T0 = new Date('2026-12-01T12:00:00.000Z');

const require = createRequire(import.meta.url);
const event = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(require.resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'), 'utf8'),
  ),
);
// Dated at T0, inside the window whatever the test's clock.
const batch = encodeBatch([{ ...event, occurred_at: T0.toISOString() }], { agentVersion: '0.1.0' });

function setup(clock = { at: T0 }) {
  const store = new MemoryEventStore();
  const app = buildApp({
    store,
    devTokens: ['dev-local'],
    devices: new MemoryDeviceRegistry(policy),
    logger: false,
    now: () => clock.at,
  });
  const registerDevice = (token: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
  const rotate = (token: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/devices/credential',
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
  const upload = (token: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: { authorization: `Bearer ${token}` },
      payload: batch,
    });
  return { app, store, clock, registerDevice, rotate, upload };
}

function claims(token: string): { sub: string; iat: number; exp: number; jti: string } {
  return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as never;
}

const seconds = (n: number) => n * 1000;
const later = (ms: number) => new Date(T0.getTime() + ms);

describe('device credential', () => {
  it('is a JWT whose exp the collector can read', () => {
    const issued = issueCredential('dev_x', T0, 3600);
    expect(issued.token.split('.')).toHaveLength(3);
    expect(claims(issued.token)).toMatchObject({ sub: 'dev_x', exp: T0.getTime() / 1000 + 3600 });
    expect(issued.expiresAt).toEqual(later(seconds(3600)));
    expect(issued.sha256).toEqual(sha256(issued.token));
  });

  it('is unique per issue, even for the same device and second', () => {
    expect(issueCredential('dev_x', T0, 60).token).not.toBe(issueCredential('dev_x', T0, 60).token);
  });

  it('reads only a well-formed bearer header', () => {
    expect(bearer('Bearer abc')).toBe('abc');
    expect(bearer('bearer abc')).toBeNull();
    expect(bearer('Bearer a b')).toBeNull();
    expect(bearer(undefined)).toBeNull();
  });
});

describe('POST /v1/devices/register', () => {
  it('returns a device ID and a credential in the agreed shape', async () => {
    const { registerDevice } = setup();
    const res = await registerDevice('jamf-provisioned-1');
    expect(res.statusCode).toBe(200);
    const body = DeviceRegistration.parse(res.json());
    expect(body.device_id).toMatch(/^dev_[0-9a-f]{20}$/);
    expect(claims(body.credential).sub).toBe(body.device_id);
  });

  it('returns the same device for the same registration credential', async () => {
    const { registerDevice } = setup();
    const first = DeviceRegistration.parse((await registerDevice('jamf-provisioned-1')).json());
    const again = DeviceRegistration.parse((await registerDevice('jamf-provisioned-1')).json());
    const other = DeviceRegistration.parse((await registerDevice('jamf-provisioned-2')).json());
    expect(again.device_id).toBe(first.device_id);
    expect(again.credential).not.toBe(first.credential);
    expect(other.device_id).not.toBe(first.device_id);
  });

  it('revokes the earlier credential when the device registers again', async () => {
    const { registerDevice, rotate } = setup();
    const first = DeviceRegistration.parse((await registerDevice('jamf-provisioned-1')).json());
    await registerDevice('jamf-provisioned-1');
    expect((await rotate(first.credential)).statusCode).toBe(401);
  });

  it('answers 401 without a bearer token', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it('answers 429 with Retry-After when one credential registers in a loop', async () => {
    const { registerDevice } = setup();
    let res;
    for (let i = 0; i < 21; i++) res = await registerDevice('jamf-looping');
    expect(res?.statusCode).toBe(429);
    expect(Number(res?.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  it('answers 503 with Retry-After when the registry is down', async () => {
    const down: DeviceRegistry = {
      register: () => Promise.reject(new StoreUnavailableError()),
      rotate: () => Promise.reject(new StoreUnavailableError()),
      authenticate: () => Promise.reject(new StoreUnavailableError()),
    };
    const app = buildApp({ store: new MemoryEventStore(), devices: down, logger: false });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      headers: { authorization: 'Bearer jamf-provisioned-1' },
      payload: {},
    });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
  });
});

describe('POST /v1/devices/credential', () => {
  it('issues the next credential for the same device', async () => {
    const { registerDevice, rotate, clock } = setup();
    const reg = DeviceRegistration.parse((await registerDevice('jamf-provisioned-1')).json());
    clock.at = later(seconds(80_000));
    const res = await rotate(reg.credential);
    expect(res.statusCode).toBe(200);
    const next = DeviceCredentialRotation.parse(res.json()).credential;
    expect(claims(next).sub).toBe(reg.device_id);
    expect(claims(next).exp).toBe(clock.at.getTime() / 1000 + policy.ttlSeconds);
  });

  it('keeps the old credential valid only for the overlap', async () => {
    const { registerDevice, rotate, clock } = setup();
    const reg = DeviceRegistration.parse((await registerDevice('jamf-provisioned-1')).json());
    await rotate(reg.credential);

    clock.at = later(seconds(policy.overlapSeconds - 1));
    expect((await rotate(reg.credential)).statusCode).toBe(200);
    clock.at = later(seconds(policy.overlapSeconds));
    expect((await rotate(reg.credential)).statusCode).toBe(401);
  });

  it('answers 401 for an unknown or expired credential', async () => {
    const { registerDevice, rotate, clock } = setup();
    expect((await rotate('never-issued')).statusCode).toBe(401);
    const reg = DeviceRegistration.parse((await registerDevice('jamf-provisioned-1')).json());
    clock.at = later(seconds(policy.ttlSeconds));
    const res = await rotate(reg.credential);
    expect(res.statusCode).toBe(401);
    expect(res.json<{ detail: string }>().detail).toContain('Register again');
  });
});

describe('POST /v1/logs with a device credential', () => {
  it('accepts a registered credential', async () => {
    const { registerDevice, upload, store } = setup();
    const reg = DeviceRegistration.parse((await registerDevice('jamf-provisioned-1')).json());
    expect((await upload(reg.credential)).statusCode).toBe(200);
    expect(store.messages.size).toBe(1);
  });

  it('answers 401 to an unknown or expired credential, and stores nothing', async () => {
    const { registerDevice, upload, store, clock } = setup();
    expect((await upload('never-issued')).statusCode).toBe(401);
    const reg = DeviceRegistration.parse((await registerDevice('jamf-provisioned-1')).json());
    clock.at = later(seconds(policy.ttlSeconds));
    const res = await upload(reg.credential);
    expect(res.statusCode).toBe(401);
    expect(res.json<{ detail: string }>().detail).toContain('register again');
    expect(store.messages.size).toBe(0);
  });

  it('accepts a rotated-away credential during the overlap, then refuses it', async () => {
    const { registerDevice, rotate, upload, clock } = setup();
    const reg = DeviceRegistration.parse((await registerDevice('jamf-provisioned-1')).json());
    const next = DeviceCredentialRotation.parse((await rotate(reg.credential)).json()).credential;

    clock.at = later(seconds(policy.overlapSeconds - 1));
    expect((await upload(reg.credential)).statusCode).toBe(200);
    clock.at = later(seconds(policy.overlapSeconds));
    expect((await upload(reg.credential)).statusCode).toBe(401);
    expect((await upload(next)).statusCode).toBe(200);
  });

  it('answers 401 to a credential revoked by registering again', async () => {
    const { registerDevice, upload } = setup();
    const first = DeviceRegistration.parse((await registerDevice('jamf-provisioned-1')).json());
    await registerDevice('jamf-provisioned-1');
    expect((await upload(first.credential)).statusCode).toBe(401);
  });

  it('accepts a configured dev token without the device flow', async () => {
    const { upload } = setup();
    expect((await upload('dev-local')).statusCode).toBe(200);
    expect((await upload('dev-other')).statusCode).toBe(401);
  });

  it('answers 503 with Retry-After when the registry cannot check the credential', async () => {
    const down: DeviceRegistry = {
      register: () => Promise.reject(new StoreUnavailableError()),
      rotate: () => Promise.reject(new StoreUnavailableError()),
      authenticate: () => Promise.reject(new StoreUnavailableError()),
    };
    const store = new MemoryEventStore();
    const app = buildApp({ store, devices: down, logger: false });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: { authorization: 'Bearer anything' },
      payload: batch,
    });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(store.messages.size).toBe(0);
  });
});
