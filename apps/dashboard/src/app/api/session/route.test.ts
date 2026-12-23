import { api } from '@fwcoach/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Session } from '@/lib/session';

import { GET } from './route';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function useApi() {
  vi.stubEnv('API_BASE_URL', 'http://api.test');
  vi.stubEnv('DASHBOARD_DEV_ENGINEER', 'e-100');
  vi.stubEnv('DASHBOARD_DEV_ORG_UNIT', 'org-eng');
}

const myData = (
  orgUnitId: string,
  roles: api.Role[] = [api.Role.Engineer, api.Role.Manager],
): api.MyData => ({
  engineer: { id: 'e-100', name: 'Avery Stone', orgUnit: { id: orgUnitId, name: 'Engineering' } },
  roles,
  range: { from: '2026-11-01', to: '2026-12-01' },
  dataThrough: null,
  devices: [],
  harnesses: [],
  events: [],
  totalEvents: 0,
  nextCursor: null,
  retentionMonths: 13,
});

function answer(status: number, body: unknown) {
  const upstream = vi.fn((_url: string, _init: RequestInit) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
  vi.stubGlobal('fetch', upstream);
  return upstream;
}

describe('session route', () => {
  it('answers a bad config with a 503 problem', async () => {
    vi.stubEnv('API_BASE_URL', 'http://api.test');
    vi.stubEnv('DASHBOARD_DEV_ENGINEER', '');
    const response = await GET();
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(await response.json()).toMatchObject({
      type: 'about:blank',
      title: 'Service Unavailable',
      status: 503,
      detail: expect.stringContaining('Invalid dashboard config') as unknown,
    });
  });

  it('takes the names from /v1/me/data, asked as the configured identity', async () => {
    useApi();
    const upstream = answer(200, myData('org-eng'));
    const response = await GET();
    expect(response.status).toBe(200);
    expect(Session.parse(await response.json())).toMatchObject({
      engineerId: 'e-100',
      displayName: 'Avery Stone',
      orgUnitName: 'Engineering',
      isManager: true,
    });
    const [url, init] = upstream.mock.calls[0] ?? [];
    expect(url).toBe('http://api.test/v1/me/data');
    expect(new Headers(init?.headers).get('x-dev-engineer')).toBe('e-100');
  });

  it('leaves the org unit name out when the directory has the caller in another unit', async () => {
    useApi();
    answer(200, myData('org-payments'));
    const session = Session.parse(await (await GET()).json());
    expect(session.displayName).toBe('Avery Stone');
    expect(session.orgUnitName).toBeNull();
  });

  it('marks someone with no reports as not a manager, so they land on My data', async () => {
    useApi();
    answer(200, myData('org-eng', [api.Role.Engineer]));
    const session = Session.parse(await (await GET()).json());
    expect(session.isManager).toBe(false);
  });

  it('shows IDs when the caller is not in the directory', async () => {
    useApi();
    answer(404, { type: 'about:blank', title: 'Not Found', status: 404, detail: 'Not found.' });
    const session = Session.parse(await (await GET()).json());
    expect(session).toMatchObject({
      engineerId: 'e-100',
      displayName: null,
      orgUnitName: null,
      isManager: false,
    });
  });

  it('answers 502 when /v1/me/data fails or breaks the contract', async () => {
    useApi();
    answer(500, {});
    expect((await GET()).status).toBe(502);
    answer(200, { engineer: { id: 'e-100' } });
    const response = await GET();
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      detail: expect.stringContaining('does not match the contract') as unknown,
    });
  });
});
