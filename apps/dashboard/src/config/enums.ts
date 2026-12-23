/** Every status or kind is a const object with a type (AGENTS.md, Everywhere). */

export const ServerMode = {
  /** No API configured. The proxy answers from src/mock. */
  Mock: 'mock',
  /** Requests go to the fwcoach query API. */
  Api: 'api',
} as const;
export type ServerMode = (typeof ServerMode)[keyof typeof ServerMode];

/**
 * The API's admin role, as `services/api/src/auth/principal.ts` names it. The
 * dashboard only uses it to decide which pages to offer; the API enforces it.
 */
export const PLATFORM_ADMIN_ROLE = 'platform_admin';

/**
 * Who a page is for. Navigation offers a page only to its audience, so
 * default navigation never lands on a 403. The API still checks every route.
 */
export const Audience = {
  Everyone: 'everyone',
  /** Someone with a direct report today, or an admin. */
  Managers: 'managers',
  Admins: 'admins',
} as const;
export type Audience = (typeof Audience)[keyof typeof Audience];

export const Theme = {
  Light: 'light',
  Dark: 'dark',
} as const;
export type Theme = (typeof Theme)[keyof typeof Theme];

/** Dew themes by class on <html>. See @freshworks/dew-styles colors.css. */
export const DEW_THEME_CLASS: Record<Theme, string> = {
  [Theme.Light]: 'dew-light-theme',
  [Theme.Dark]: 'dew-dark-theme',
};
