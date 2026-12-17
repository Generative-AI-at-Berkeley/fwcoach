/**
 * The access rule as plain TypeScript, for tests only. It is the spec the SQL
 * is checked against (reference-model.int.test.ts): a viewer may see a
 * subject's rows dated `day` if they are the subject, a platform admin, or
 * above the subject in the management chain on that day.
 *
 * Production code never calls this. The rule that runs is app.can_view in
 * Postgres, used by row-level security and AccessPolicy.
 */
export interface ModelEdge {
  engineerId: string;
  managerId: string;
  /** UTC day, `YYYY-MM-DD`, inclusive. */
  validFrom: string;
  /** UTC day, exclusive. Null means current. */
  validTo: string | null;
}

export interface ModelViewer {
  id: string;
  platformAdmin: boolean;
}

/** ISO days compare correctly as strings. */
function holdsOn(edge: ModelEdge, day: string): boolean {
  return edge.validFrom <= day && (edge.validTo === null || edge.validTo > day);
}

/** Strictly above: true when `viewer` is somewhere up the chain from `subject` on `day`. */
export function reportsTo(
  viewer: string,
  subject: string,
  day: string,
  edges: readonly ModelEdge[],
): boolean {
  const current = edges.filter((edge) => holdsOn(edge, day));
  // Bad directory data can hold a cycle, so remember who was already visited.
  const seen = new Set<string>();
  let frontier = [subject];
  while (frontier.length > 0) {
    const managers = current
      .filter((edge) => frontier.includes(edge.engineerId))
      .map((edge) => edge.managerId)
      .filter((id) => !seen.has(id));
    for (const id of managers) seen.add(id);
    frontier = managers;
  }
  return seen.has(viewer);
}

export function canSee(
  viewer: ModelViewer,
  subject: string,
  day: string,
  edges: readonly ModelEdge[],
): boolean {
  if (viewer.id === '') return false;
  return viewer.id === subject || viewer.platformAdmin || reportsTo(viewer.id, subject, day, edges);
}
