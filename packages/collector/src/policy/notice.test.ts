import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { NOTICE_PATH, renderNotice } from './notice.js';

describe('collection notice', () => {
  // CI runs this, so the committed notice cannot drift from the allowlist.
  it('matches what gen:notice writes from the contracts allowlist', () => {
    const committed = readFileSync(NOTICE_PATH, 'utf8');
    expect(committed).toBe(renderNotice(committed));
  });

  it('lists a field under the level that sends it', () => {
    const row = renderNotice(readFileSync(NOTICE_PATH, 'utf8'))
      .split('\n')
      .find((line) => line.startsWith('| `tool_failed` |'));
    expect(row).toBe(
      '| `tool_failed` | `data.tool.is_interrupt`, `data.tool.duration_ms`, `ext.fwcoach.denial.kind`, `ext.fwcoach.denial.before_run` | `data.tool.name`, `data.tool.failure_type` |',
    );
  });

  it('refuses a notice without the generated section markers', () => {
    expect(() => renderNotice('# Collection notice\n')).toThrow(/markers/);
  });
});
