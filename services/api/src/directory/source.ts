import type { DirectoryRecord } from '@fwcoach/contracts';

/**
 * Where people and reporting lines come from. `syncDirectory` (sync.ts)
 * loads any source into engineer, org_unit and manager_edge.
 *
 *   - `csvDirectorySource` (csv.ts): the roster export the spec allows as a fallback.
 *   - `recordsSource`: records already in memory, such as `generateOrg` from
 *     packages/testkit for tests and the demo.
 *
 * The real HR integration arrives later as another implementation of this.
 */
export interface DirectorySource {
  readonly name: string;
  records(): AsyncIterable<DirectoryRecord>;
}

export function recordsSource(name: string, records: readonly DirectoryRecord[]): DirectorySource {
  return {
    name,
    // eslint-disable-next-line @typescript-eslint/require-await -- the interface is async for sources that page.
    async *records() {
      yield* records;
    },
  };
}
