import type { DriftCounts } from './types.js';

/** The record types and fields one harness's format doc lists. */
export interface FormatSpec {
  recordTypes: ReadonlySet<string>;
  /** Known keys per scope. A scope with no entry is not checked. */
  fields: Readonly<Partial<Record<string, ReadonlySet<string>>>>;
}

// Names are format keys, never values. Cap them anyway so a runaway format
// cannot grow the counts without bound.
const MAX_NAMES = 200;

// A record type or field key is a short identifier. A corrupt line can put
// any text in either, and names go to logs and the heartbeat, so anything
// else is counted under one bucket and never echoed.
const SAFE_NAME = /^[a-z][\w-]{0,63}$/;
const OTHER = '(other)';
const safe = (name: string): string => (SAFE_NAME.test(name) ? name : OTHER);

/**
 * Counts format drift across passes, for every adapter. Names are reported
 * the first time they are seen. Every count is cumulative since the adapter
 * was created, so a reader wanting a per-interval figure diffs two snapshots.
 */
export class FormatDrift {
  private readonly counts: DriftCounts = {
    unknownRecordTypes: 0,
    unknownFields: 0,
    unparsableLines: 0,
    namesDropped: 0,
    names: {},
  };

  constructor(
    private readonly spec: FormatSpec,
    private readonly onNew: (name: string) => void = () => undefined,
  ) {}

  unparsable(count = 1): void {
    this.counts.unparsableLines += count;
  }

  /** True if `type` is a known record type. Unknown ones are counted. */
  recordType(type: unknown): type is string {
    const name = typeof type === 'string' ? type : '(none)';
    if (this.spec.recordTypes.has(name)) return true;
    this.counts.unknownRecordTypes += 1;
    this.note(`record:${typeof type === 'string' ? safe(name) : name}`);
    return false;
  }

  /** Counts every key in `keys` that the spec does not list for `scope`. */
  fields(scope: string, keys: readonly string[]): void {
    const known = this.spec.fields[scope];
    if (known === undefined) return;
    for (const key of keys) {
      if (known.has(key)) continue;
      this.counts.unknownFields += 1;
      this.note(`field:${scope}.${safe(key)}`);
    }
  }

  /**
   * A known field held a value the adapter does not map, such as a new status.
   * Only the field's name is recorded: the value can be free text.
   */
  unknownValue(scope: string, key: string): void {
    this.counts.unknownFields += 1;
    this.note(`value:${scope}.${safe(key)}`);
  }

  snapshot(): DriftCounts {
    return { ...this.counts, names: { ...this.counts.names } };
  }

  private note(name: string): void {
    const seen = this.counts.names[name];
    if (seen !== undefined) this.counts.names[name] = seen + 1;
    else if (Object.keys(this.counts.names).length < MAX_NAMES) {
      this.counts.names[name] = 1;
      this.onNew(name);
    } else {
      // Still in the totals above, just without a name of its own.
      this.counts.namesDropped += 1;
    }
  }
}
