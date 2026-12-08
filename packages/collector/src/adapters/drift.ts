import type { DriftCounts } from './types.js';

/** The record types and fields one harness's format doc lists. */
export interface FormatSpec {
  recordTypes: ReadonlySet<string>;
  /** Known keys per scope. A scope with no entry is not checked. */
  fields: Readonly<Record<string, ReadonlySet<string>>>;
}

// Names come from harness files. Cap their count and length, and keep only
// safe characters, so a runaway or hostile format cannot grow the counts or
// put free text into a log.
const MAX_NAMES = 200;
const MAX_NAME_LENGTH = 64;

/**
 * Counts format drift across passes, for every adapter. Names are format keys,
 * never values, and each is reported once, the first time it is seen.
 */
export class FormatDrift {
  private readonly counts: DriftCounts = {
    unknownRecordTypes: 0,
    unknownFields: 0,
    unparsableLines: 0,
    names: {},
  };

  constructor(
    private readonly spec: FormatSpec,
    private readonly onNew: (name: string) => void = () => undefined,
  ) {}

  unparsable(): void {
    this.counts.unparsableLines += 1;
  }

  /** True if `type` is a known record type. Unknown ones are counted. */
  recordType(type: unknown): type is string {
    const name = typeof type === 'string' ? type : '(none)';
    if (this.spec.recordTypes.has(name)) return true;
    this.counts.unknownRecordTypes += 1;
    this.note(`record:${name}`);
    return false;
  }

  /** Counts every key of `keys` that the spec does not list for `scope`. */
  fields(scope: string, keys: readonly string[]): void {
    const known = this.spec.fields[scope];
    if (known === undefined) return;
    for (const key of keys) {
      if (known.has(key)) continue;
      this.counts.unknownFields += 1;
      this.note(`field:${scope}.${key}`);
    }
  }

  /**
   * A known field held a value the adapter does not map, such as a new status.
   * Only the field's name is recorded: the value can be free text.
   */
  unknownValue(scope: string, key: string): void {
    this.counts.unknownFields += 1;
    this.note(`value:${scope}.${key}`);
  }

  snapshot(): DriftCounts {
    return { ...this.counts, names: { ...this.counts.names } };
  }

  private note(raw: string): void {
    const name = raw.replace(/[^\w.:()-]/g, '_').slice(0, MAX_NAME_LENGTH);
    const seen = this.counts.names[name];
    if (seen !== undefined) this.counts.names[name] = seen + 1;
    else if (Object.keys(this.counts.names).length < MAX_NAMES) {
      this.counts.names[name] = 1;
      this.onNew(name);
    }
  }
}
