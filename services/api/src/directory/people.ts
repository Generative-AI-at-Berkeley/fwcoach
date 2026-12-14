import type pg from 'pg';

/** A person as the API shows them: `engineer` in api.MyData and api.EngineerDetail. */
export interface Person {
  id: string;
  name: string;
  orgUnit: { id: string; name: string };
}

export async function findPerson(
  client: pg.PoolClient,
  engineerId: string,
): Promise<Person | null> {
  const { rows } = await client.query<{
    id: string;
    name: string;
    unit: string;
    unit_name: string;
  }>(
    `select e.employee_id as id, e.display_name as name, u.id as unit, u.name as unit_name
       from app.engineer e
       join app.org_unit u on u.id = e.department_id
      where e.employee_id = $1`,
    [engineerId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return { id: row.id, name: row.name, orgUnit: { id: row.unit, name: row.unit_name } };
}

/** How far up the walk goes. No real chain is this long. It only bounds a cycle in bad data. */
const MAX_DEPTH = 64;

/**
 * Managers above an engineer on a UTC day, top first, for breadcrumbs. This
 * is display only. Whether the caller may see the engineer is app.can_view.
 */
export async function managementChain(
  client: pg.PoolClient,
  engineerId: string,
  day: string,
): Promise<{ id: string; name: string }[]> {
  const { rows } = await client.query<{ id: string; name: string }>(
    `with recursive chain as (
       select e.manager_id, 1 as depth
         from app.manager_edge e
        where e.engineer_id = $1
          and e.valid_from <= $2::date and (e.valid_to is null or e.valid_to > $2::date)
       union all
       select e.manager_id, c.depth + 1
         from app.manager_edge e
         join chain c on e.engineer_id = c.manager_id
        where e.valid_from <= $2::date and (e.valid_to is null or e.valid_to > $2::date)
          and c.depth < $3
     )
     select m.employee_id as id, m.display_name as name
       from (select manager_id, min(depth) as depth from chain group by manager_id) c
       join app.engineer m on m.employee_id = c.manager_id
      order by c.depth desc`,
    [engineerId, day, MAX_DEPTH],
  );
  return rows;
}
