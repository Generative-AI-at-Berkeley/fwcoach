import { api } from '@fwcoach/contracts';
import { NextResponse } from 'next/server';

import { PLATFORM_ADMIN_ROLE, ServerMode } from '@/config/enums';
import { ConfigError, loadServerConfig } from '@/config/server';
import { problemResponse } from '@/lib/problem-response';
import type { Session } from '@/lib/session';
import { fetchApi, UpstreamError, type ApiServerConfig } from '@/lib/upstream';
import { MOCK_VIEWER } from '@/mock/org';

// Reads config per request. Never prerender it at build time.
export const dynamic = 'force-dynamic';

const NO_STORE = { 'cache-control': 'no-store' };

type Directory = Pick<Session, 'displayName' | 'orgUnitName' | 'isManager'>;

/**
 * The caller's names and roles from the directory, through `GET /v1/me/data`.
 * A 404 there means the caller is not in the directory, which is a known
 * state: the header shows the IDs and the My data page explains why. Someone
 * not in the directory has no reports. Any other failure is an error, not a
 * reason to show IDs quietly.
 */
async function fromDirectory(config: ApiServerConfig, requestId: string): Promise<Directory> {
  const response = await fetchApi(config, 'me/data', requestId);
  if (response.status === 404) return { displayName: null, orgUnitName: null, isManager: false };
  if (!response.ok) {
    throw new UpstreamError(
      502,
      `The API answered ${response.status} to /v1/me/data, so the dashboard cannot say who you are. Check the API logs for request ID ${requestId}.`,
    );
  }
  const parsed = api.MyData.safeParse(await response.json());
  if (!parsed.success) {
    throw new UpstreamError(
      502,
      'The response from /v1/me/data does not match the contract in packages/contracts. The API and dashboard disagree on its shape.',
    );
  }
  const { engineer, roles } = parsed.data;
  return {
    displayName: engineer.name,
    isManager: roles.includes(api.Role.Manager),
    // The org unit shown is the configured one. Its name only applies if the
    // directory puts the caller in that same unit.
    orgUnitName: engineer.orgUnit.id === config.devOrgUnit ? engineer.orgUnit.name : null,
  };
}

/** Who the dashboard is acting as. See src/lib/session.ts. */
export async function GET(): Promise<Response> {
  const requestId = crypto.randomUUID();
  let config;
  try {
    config = loadServerConfig();
  } catch (error) {
    if (error instanceof ConfigError) return problemResponse(503, error.message, requestId);
    throw error;
  }
  if (config.mode === ServerMode.Mock) {
    const session: Session = { mode: ServerMode.Mock, ...MOCK_VIEWER };
    return NextResponse.json(session, { headers: NO_STORE });
  }

  let directory;
  try {
    directory = await fromDirectory(config, requestId);
  } catch (error) {
    if (error instanceof UpstreamError) {
      return problemResponse(error.status, error.message, requestId);
    }
    throw error;
  }
  const session: Session = {
    mode: ServerMode.Api,
    engineerId: config.devEngineer,
    orgUnitId: config.devOrgUnit,
    ...directory,
    isAdmin: (config.devRoles ?? '')
      .split(',')
      .map((role) => role.trim())
      .includes(PLATFORM_ADMIN_ROLE),
  };
  return NextResponse.json(session, { headers: NO_STORE });
}
