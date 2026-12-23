import { describe, expect, it } from 'vitest';

import { ROUTES } from '@/config/constants';
import { ServerMode } from '@/config/enums';
import { landingRoute, visibleNavGroups } from '@/config/nav';
import type { Session } from '@/lib/session';

const session = (roles: Pick<Session, 'isManager' | 'isAdmin'>): Session => ({
  mode: ServerMode.Api,
  engineerId: 'e-200',
  orgUnitId: 'org-eng',
  displayName: null,
  orgUnitName: null,
  ...roles,
});

const hrefs = (s: Session | null) =>
  visibleNavGroups(s).flatMap((group) => group.items.map((item) => item.href));

const MANAGER_PAGES = [ROUTES.skills, ROUTES.leaders, ROUTES.org, ROUTES.practice, ROUTES.me];

describe('nav by role', () => {
  it('lands someone with no reports on My data and offers only that', () => {
    const engineer = session({ isManager: false, isAdmin: false });
    expect(landingRoute(engineer)).toBe(ROUTES.me);
    expect(hrefs(engineer)).toEqual([ROUTES.me]);
  });

  it('lands a manager on Skill adoption and hides admin pages', () => {
    const manager = session({ isManager: true, isAdmin: false });
    expect(landingRoute(manager)).toBe(ROUTES.skills);
    expect(hrefs(manager)).toEqual(MANAGER_PAGES);
  });

  it('offers an admin every page', () => {
    expect(hrefs(session({ isManager: false, isAdmin: true }))).toEqual([
      ...MANAGER_PAGES,
      ROUTES.fleet,
      ROUTES.accessLog,
    ]);
  });

  it('offers only pages for everyone while the session loads', () => {
    expect(hrefs(null)).toEqual([ROUTES.me]);
  });
});
