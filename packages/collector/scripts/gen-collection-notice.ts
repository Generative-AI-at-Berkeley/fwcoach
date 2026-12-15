/**
 * pnpm --filter @fwcoach/collector gen:notice: writes the field table in
 * docs/privacy/collection-notice.md from the contracts allowlist. See
 * src/policy/notice.ts.
 */
import { readFileSync, writeFileSync } from 'node:fs';

import { NOTICE_PATH, renderNotice } from '../src/policy/notice.js';

writeFileSync(NOTICE_PATH, renderNotice(readFileSync(NOTICE_PATH, 'utf8')));
