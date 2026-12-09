import { api } from '@fwcoach/contracts';
import type pg from 'pg';
import { z } from 'zod';

const rangeQuery = z.object(api.Range.shape);
export type ReportRange = z.infer<typeof rangeQuery>;

export function reportRange(query: unknown): ReportRange | null {
  const result = rangeQuery.safeParse(query);
  return result.success && result.data.from < result.data.to ? result.data : null;
}

export async function reportPolicyReady(client: pg.PoolClient): Promise<boolean> {
  const { rows } = await client.query<{ ready: boolean }>(`
    select case when to_regprocedure('app.reports_to(text,text,date)') is not null
      and to_regclass('app.engineer') is not null and to_regclass('app.org_unit') is not null
      and to_regclass('app.manager_edge') is not null
      then has_table_privilege('app.request_rollup_daily', 'select')
        and row_security_active('app.request_rollup_daily')
        and has_table_privilege('app.session_activity_daily', 'select')
        and row_security_active('app.session_activity_daily')
        and has_table_privilege('app.rollup_day', 'select')
      else false end as ready`);
  return rows[0]?.ready === true;
}

export async function dataThrough(client: pg.PoolClient, { from, to }: ReportRange) {
  const { rows } = await client.query<{ day: string | null }>(
    'select max(day)::text as day from app.rollup_day where day >= $1 and day < $2',
    [from, to],
  );
  return rows[0]?.day ?? null;
}
