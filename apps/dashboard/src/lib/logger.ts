/**
 * Server-side logs for the dashboard's /api routes, to stdout for the
 * container. Keys that could hold a secret are redacted as a backstop. The
 * rule is still to never pass a token, request body or payload to it.
 */
import 'server-only';

import { LOG_REDACT_CENSOR, LOG_REDACT_PATHS } from '@fwcoach/contracts';
import { pino } from 'pino';

export const logger = pino({
  name: 'fwcoach-dashboard',
  redact: { paths: [...LOG_REDACT_PATHS], censor: LOG_REDACT_CENSOR },
});
