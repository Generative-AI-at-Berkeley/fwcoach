import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createLogger } from '../logger.js';
import {
  DEVICE_FILE,
  JamfCredentialProvider,
  readDeviceId,
  RegistrationCooldownError,
} from './jamf-credential-provider.js';

const DAY = 86_400_000;
const REGISTER_PATH = '/v1/devices/register';
const ROTATE_PATH = '/v1/devices/credential';
const start = new Date('2026-12-06T00:00:00Z');

/** An unsigned JWT expiring `lifetimeMs` after `issued`. The collector never checks signatures. */
function jwt(name: string, issued: Date, lifetimeMs: number): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ sub: name, exp: (issued.getTime() + lifetimeMs) / 1000 })}.`;
}

interface Call {
  path: string | undefined;
  authorization: string | undefined;
}

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** Stub pipeline. `answers` maps a path to its responses, used in order. */
async function pipeline(answers: Record<string, { status: number; body?: unknown }[]>) {
  const calls: Call[] = [];
  const server = createServer((req, res) => {
    calls.push({ path: req.url, authorization: req.headers.authorization });
    const next = answers[req.url ?? '']?.shift() ?? { status: 500 };
    res.writeHead(next.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(next.body ?? {}));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  closers.push(() => server.close());
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, calls };
}

function setup(
  baseUrl: string,
  clock: { now: Date },
  paths = { registerPath: REGISTER_PATH, rotatePath: ROTATE_PATH },
  stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-auth-')),
) {
  const registrationCredentialPath = join(stateDir, '..', `jamf-${String(Math.random())}`);
  writeFileSync(registrationCredentialPath, 'jamf-one-time\n');
  const make = () =>
    new JamfCredentialProvider({
      baseUrl,
      ...paths,
      registrationCredentialPath,
      stateDir,
      logger: createLogger('silent'),
      now: () => clock.now,
    });
  return { stateDir, make };
}

const registered = (token: string, deviceId = 'dev_SYNTHETIC0001') => ({
  status: 200,
  body: { device_id: deviceId, credential: token },
});

const storedDeviceId = (stateDir: string) =>
  (JSON.parse(readFileSync(join(stateDir, DEVICE_FILE), 'utf8')) as { device_id: string })
    .device_id;

describe('JamfCredentialProvider', () => {
  it('registers once with the Jamf credential and keeps the device credential at mode 0600', async () => {
    const clock = { now: start };
    const first = jwt('first', start, DAY);
    const { url, calls } = await pipeline({ [REGISTER_PATH]: [registered(first)] });
    const { stateDir, make } = setup(url, clock);

    const provider = make();
    expect(await provider.current()).toEqual({
      token: first,
      expiresAt: new Date(start.getTime() + DAY),
    });
    expect(await provider.deviceId()).toBe('dev_SYNTHETIC0001');
    expect(calls).toEqual([{ path: REGISTER_PATH, authorization: 'Bearer jamf-one-time' }]);
    expect(statSync(join(stateDir, DEVICE_FILE)).mode & 0o777).toBe(0o600);

    // A restart reads the stored credential instead of registering again.
    expect((await make().current()).token).toBe(first);
    expect(calls).toHaveLength(1);
  });

  it('rotates when less than a tenth of the lifetime is left, whatever the lifetime', async () => {
    const clock = { now: start };
    const first = jwt('first', start, 27 * DAY);
    const second = jwt('second', start, 30 * DAY);
    const { url, calls } = await pipeline({
      [REGISTER_PATH]: [registered(first)],
      [ROTATE_PATH]: [{ status: 200, body: { credential: second } }],
    });
    const provider = setup(url, clock).make();
    await provider.current();

    clock.now = new Date(start.getTime() + 24 * DAY);
    expect((await provider.current()).token).toBe(first);

    clock.now = new Date(start.getTime() + 25 * DAY);
    expect((await provider.current()).token).toBe(second);
    expect(calls.at(-1)).toEqual({ path: ROTATE_PATH, authorization: `Bearer ${first}` });
  });

  it('keeps the current credential when rotation fails before it expires', async () => {
    const clock = { now: start };
    const first = jwt('first', start, DAY);
    const { url } = await pipeline({
      [REGISTER_PATH]: [registered(first)],
      [ROTATE_PATH]: [{ status: 503 }],
    });
    const provider = setup(url, clock).make();
    await provider.current();

    clock.now = new Date(start.getTime() + 0.95 * DAY);
    expect((await provider.current()).token).toBe(first);
  });

  it('registers again after a 401 when rotation is refused too, once the cooldown has passed', async () => {
    const clock = { now: start };
    const first = jwt('first', start, 2 * DAY);
    const fresh = jwt('fresh', start, 2 * DAY);
    const { url } = await pipeline({
      [REGISTER_PATH]: [registered(first), registered(fresh)],
      [ROTATE_PATH]: [{ status: 401 }],
    });
    const provider = setup(url, clock).make();
    await provider.current();

    clock.now = new Date(start.getTime() + DAY);
    await provider.invalidate();
    expect((await provider.current()).token).toBe(fresh);
  });

  it('does not register again within a day of registering, even after a restart', async () => {
    const clock = { now: start };
    const first = jwt('first', start, 2 * DAY);
    const { url, calls } = await pipeline({
      [REGISTER_PATH]: [registered(first), registered(jwt('fresh', start, 2 * DAY))],
      [ROTATE_PATH]: [{ status: 401 }, { status: 401 }],
    });
    const { make } = setup(url, clock);
    const provider = make();
    await provider.current();

    clock.now = new Date(start.getTime() + DAY - 1);
    await provider.invalidate();
    await expect(provider.current()).rejects.toBeInstanceOf(RegistrationCooldownError);

    const restarted = make();
    await restarted.invalidate();
    await expect(restarted.current()).rejects.toBeInstanceOf(RegistrationCooldownError);
    expect(calls.filter((c) => c.path === REGISTER_PATH)).toHaveLength(1);
  });

  it('moves an unreadable device file aside and registers again', async () => {
    const clock = { now: start };
    const fresh = jwt('fresh', start, DAY);
    const { url } = await pipeline({ [REGISTER_PATH]: [registered(fresh)] });
    const { stateDir, make } = setup(url, clock);
    writeFileSync(join(stateDir, DEVICE_FILE), '{"device_id": tru');

    expect((await make().current()).token).toBe(fresh);
    expect(readdirSync(stateDir).some((f) => f.startsWith(`${DEVICE_FILE}.corrupt-`))).toBe(true);
    expect(JSON.parse(readFileSync(join(stateDir, DEVICE_FILE), 'utf8'))).toMatchObject({
      credential: fresh,
    });
  });

  it('registers again when the stored credential has expired and rotation is refused', async () => {
    const clock = { now: start };
    const issued = new Date(start.getTime() - 2 * DAY);
    const fresh = jwt('fresh', start, DAY);
    const { url } = await pipeline({
      [ROTATE_PATH]: [{ status: 401 }],
      [REGISTER_PATH]: [registered(fresh, 'dev_SYNTHETIC0002')],
    });
    const { stateDir, make } = setup(url, clock);
    writeFileSync(
      join(stateDir, DEVICE_FILE),
      JSON.stringify({
        device_id: 'dev_SYNTHETIC0001',
        credential: jwt('expired', issued, DAY),
        received_at: issued.toISOString(),
        registered_at: issued.toISOString(),
      }),
    );

    const provider = make();
    expect((await provider.current()).token).toBe(fresh);
    expect(await provider.deviceId()).toBe('dev_SYNTHETIC0002');
  });

  it('returns the stored device ID without the network, even when the credential has expired', async () => {
    const clock = { now: start };
    const issued = new Date(start.getTime() - 2 * DAY);
    const { url, calls } = await pipeline({});
    const { stateDir, make } = setup(url, clock);
    writeFileSync(
      join(stateDir, DEVICE_FILE),
      JSON.stringify({
        device_id: 'dev_SYNTHETIC0001',
        credential: jwt('expired', issued, DAY),
        received_at: issued.toISOString(),
        registered_at: issued.toISOString(),
      }),
    );

    const provider = make();
    expect(await provider.deviceId()).toBe('dev_SYNTHETIC0001');
    await provider.invalidate();
    expect(await provider.deviceId()).toBe('dev_SYNTHETIC0001');
    expect(calls).toEqual([]);
  });

  it('registers once when called concurrently on first run', async () => {
    const clock = { now: start };
    const { url, calls } = await pipeline({
      [REGISTER_PATH]: [
        registered(jwt('a', start, DAY), 'dev_SYNTHETIC0001'),
        registered(jwt('b', start, DAY), 'dev_SYNTHETIC0002'),
      ],
    });
    const provider = setup(url, clock).make();

    const [first, second] = await Promise.all([provider.deviceId(), provider.deviceId()]);
    expect(calls.filter((c) => c.path === REGISTER_PATH)).toHaveLength(1);
    expect(second).toBe(first);
  });

  it('keeps the device after a 401 when rotation fails for another reason', async () => {
    const clock = { now: start };
    const first = jwt('first', start, DAY);
    const second = jwt('second', start, DAY);
    const { url, calls } = await pipeline({
      [REGISTER_PATH]: [
        registered(first),
        registered(jwt('fresh', start, DAY), 'dev_SYNTHETIC0002'),
      ],
      [ROTATE_PATH]: [{ status: 503 }, { status: 200, body: { credential: second } }],
    });
    const { stateDir, make } = setup(url, clock);
    const provider = make();
    await provider.current();

    await provider.invalidate();
    await expect(provider.current()).rejects.toThrow('HTTP 503');
    expect(calls.filter((c) => c.path === REGISTER_PATH)).toHaveLength(1);
    expect(storedDeviceId(stateDir)).toBe('dev_SYNTHETIC0001');

    // The refused credential is not handed out again. The next call rotates.
    expect((await provider.current()).token).toBe(second);
  });

  it.each(['/telemetry', '/telemetry/'])(
    'keeps the path prefix of the base URL %s',
    async (prefix) => {
      const clock = { now: start };
      const first = jwt('first', start, DAY);
      const { url, calls } = await pipeline({
        [`/telemetry${REGISTER_PATH}`]: [registered(first)],
        [`/telemetry${ROTATE_PATH}`]: [
          { status: 200, body: { credential: jwt('second', start, DAY) } },
        ],
      });
      const provider = setup(`${url}${prefix}`, clock).make();
      await provider.current();
      clock.now = new Date(start.getTime() + 0.95 * DAY);
      await provider.current();

      expect(calls.map((c) => c.path)).toEqual([
        `/telemetry${REGISTER_PATH}`,
        `/telemetry${ROTATE_PATH}`,
      ]);
    },
  );

  it('uses the configured register and rotate paths', async () => {
    const clock = { now: start };
    const first = jwt('first', start, DAY);
    const { url, calls } = await pipeline({
      '/devices/enroll': [registered(first)],
      '/devices/renew': [{ status: 200, body: { credential: jwt('second', start, DAY) } }],
    });
    const provider = setup(url, clock, {
      registerPath: '/devices/enroll',
      rotatePath: '/devices/renew',
    }).make();
    await provider.current();
    clock.now = new Date(start.getTime() + 0.95 * DAY);
    await provider.current();

    expect(calls.map((c) => c.path)).toEqual(['/devices/enroll', '/devices/renew']);
  });

  it('writes device.json at mode 0600 even when a leftover temp file is 0644', async () => {
    const clock = { now: start };
    const { url } = await pipeline({ [REGISTER_PATH]: [registered(jwt('first', start, DAY))] });
    const { stateDir, make } = setup(url, clock);
    const temp = join(stateDir, `${DEVICE_FILE}.tmp`);
    writeFileSync(temp, '');
    chmodSync(temp, 0o644);

    await make().current();
    expect(statSync(join(stateDir, DEVICE_FILE)).mode & 0o777).toBe(0o600);
  });
});

describe('readDeviceId', () => {
  it('reads the registered device ID without registering or touching the file', async () => {
    const clock = { now: start };
    const { url, calls } = await pipeline({ [REGISTER_PATH]: [registered(jwt('t', start, DAY))] });
    const { stateDir, make } = setup(url, clock);
    expect(readDeviceId(stateDir)).toBeNull();

    await make().current();
    const before = readFileSync(join(stateDir, DEVICE_FILE), 'utf8');

    expect(readDeviceId(stateDir)).toBe('dev_SYNTHETIC0001');
    expect(readFileSync(join(stateDir, DEVICE_FILE), 'utf8')).toBe(before);
    expect(calls).toHaveLength(1);
  });

  it('leaves an unreadable device file where it is', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-auth-'));
    writeFileSync(join(stateDir, DEVICE_FILE), '{"device_id": tru');

    expect(readDeviceId(stateDir)).toBeNull();
    expect(readdirSync(stateDir)).toEqual([DEVICE_FILE]);
  });
});
