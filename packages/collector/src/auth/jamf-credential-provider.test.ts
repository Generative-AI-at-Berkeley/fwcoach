import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createLogger } from '../logger.js';
import {
  DEVICE_FILE,
  JamfCredentialProvider,
  REGISTER_PATH,
  ROTATE_PATH,
} from './jamf-credential-provider.js';

const DAY = 86_400_000;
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
  stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-auth-')),
) {
  const registrationCredentialPath = join(stateDir, '..', `jamf-${String(Math.random())}`);
  writeFileSync(registrationCredentialPath, 'jamf-one-time\n');
  const make = () =>
    new JamfCredentialProvider({
      baseUrl,
      registrationCredentialPath,
      stateDir,
      logger: createLogger('silent'),
      now: () => clock.now,
    });
  return { stateDir, make };
}

const registered = (token: string) => ({
  status: 200,
  body: { device_id: 'dev_SYNTHETIC0001', credential: token },
});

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

  it('registers again after a 401 when rotation is refused too', async () => {
    const clock = { now: start };
    const first = jwt('first', start, DAY);
    const fresh = jwt('fresh', start, DAY);
    const { url } = await pipeline({
      [REGISTER_PATH]: [registered(first), registered(fresh)],
      [ROTATE_PATH]: [{ status: 401 }],
    });
    const provider = setup(url, clock).make();
    await provider.current();

    await provider.invalidate();
    expect((await provider.current()).token).toBe(fresh);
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
});
