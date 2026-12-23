import type { IconName } from '@freshworks/dew-components';

import { ROUTES } from '@/config/constants';
import { Audience } from '@/config/enums';
import type { Session } from '@/lib/session';

/**
 * The icon rail, grouped by the question a manager is asking: are shared
 * skills catching on, how do my teams and tools compare, and is the practice
 * healthy. The first item the caller can open is their landing route.
 */
interface NavItem {
  label: string;
  href: string;
  icon: IconName;
  /** Dew's filled variant, shown on the active rail item as Freshworks products do. */
  activeIcon: IconName;
  /** A predicate, not a prefix, so a detail route lights up one entry. */
  isActive: (pathname: string) => boolean;
}

export interface NavGroup {
  label: string;
  /** Who sees the group. The API enforces the same rule on every route. */
  audience: Audience;
  items: readonly NavItem[];
}

const startsWith = (prefix: string) => (pathname: string) => pathname.startsWith(prefix);

const NAV_GROUPS: readonly NavGroup[] = [
  {
    label: 'Adoption',
    audience: Audience.Managers,
    items: [
      {
        label: 'Skill adoption',
        href: ROUTES.skills,
        icon: 'LeftNavBar/Analytics',
        activeIcon: 'LeftNavBar/AnalyticsSelected',
        isActive: startsWith(ROUTES.skills),
      },
    ],
  },
  {
    label: 'Organization',
    audience: Audience.Managers,
    items: [
      {
        label: 'Teams',
        href: ROUTES.leaders,
        icon: 'LeftNavBar/Organization',
        activeIcon: 'LeftNavBar/OrganizationSelected',
        // An engineer page is reached from the team drill-down.
        isActive: (pathname) =>
          pathname.startsWith(ROUTES.leaders) || pathname.startsWith('/engineers'),
      },
      {
        label: 'Tools and cost',
        href: ROUTES.org,
        icon: 'LeftNavBar/Dashboard',
        activeIcon: 'LeftNavBar/DashboardSelected',
        isActive: startsWith(ROUTES.org),
      },
    ],
  },
  {
    label: 'Practice',
    audience: Audience.Managers,
    items: [
      {
        label: 'Practice health',
        href: ROUTES.practice,
        icon: 'LeftNavBar/Workload',
        activeIcon: 'LeftNavBar/WorkloadSelected',
        isActive: startsWith(ROUTES.practice),
      },
    ],
  },
  {
    label: 'You',
    audience: Audience.Everyone,
    items: [
      {
        label: 'My data',
        href: ROUTES.me,
        icon: 'LeftNavBar/User',
        activeIcon: 'LeftNavBar/UserSelected',
        isActive: startsWith(ROUTES.me),
      },
    ],
  },
  {
    label: 'Admin',
    audience: Audience.Admins,
    items: [
      {
        label: 'Fleet health',
        href: ROUTES.fleet,
        icon: 'LeftNavBar/ITOperations',
        activeIcon: 'LeftNavBar/ITOperationsSelected',
        isActive: startsWith(ROUTES.fleet),
      },
      {
        label: 'Access log',
        href: ROUTES.accessLog,
        icon: 'LeftNavBar/AuditLogs',
        activeIcon: 'LeftNavBar/AuditLogsSelected',
        isActive: startsWith(ROUTES.accessLog),
      },
    ],
  },
];

/** Whether the session may open pages for `audience`. Null while the session loads. */
function canOpen(audience: Audience, session: Session | null): boolean {
  switch (audience) {
    case Audience.Everyone:
      return true;
    case Audience.Managers:
      return session !== null && (session.isManager || session.isAdmin);
    case Audience.Admins:
      return session !== null && session.isAdmin;
  }
}

/** The groups this session can open. Until it loads, only pages for everyone. */
export function visibleNavGroups(session: Session | null): readonly NavGroup[] {
  return NAV_GROUPS.filter((group) => canOpen(group.audience, session));
}

/**
 * Where "/" sends someone: the first nav entry they can open. Someone with no
 * reports lands on My data, not on a manager page that would answer 403.
 */
export function landingRoute(session: Session): string {
  const first = visibleNavGroups(session)[0]?.items[0];
  if (first === undefined) throw new Error('No nav entry is open to everyone. Check NAV_GROUPS.');
  return first.href;
}
