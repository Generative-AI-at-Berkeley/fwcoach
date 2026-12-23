import { z } from 'zod';

import { ServerMode } from '@/config/enums';

/**
 * Who the dashboard is acting as. Served by this app (src/app/api/session),
 * not the API: the IDs come from the dev identity in config, the names from
 * the directory through `/v1/me/data`.
 */
export const Session = z.strictObject({
  mode: z.enum([ServerMode.Mock, ServerMode.Api]),
  engineerId: z.string(),
  orgUnitId: z.string(),
  /** Display names when the dashboard knows them. Null shows the id instead. */
  displayName: z.string().nullable(),
  orgUnitName: z.string().nullable(),
  /**
   * Whether to show admin pages. Navigation only: the API still checks the
   * role on every admin route, so a wrong value shows a 403, not data.
   */
  isAdmin: z.boolean(),
  /**
   * Has a direct report today, from the roles in `/v1/me/data`. Picks the
   * landing page and hides manager pages from someone who would get a 403.
   */
  isManager: z.boolean(),
});
export type Session = z.infer<typeof Session>;
