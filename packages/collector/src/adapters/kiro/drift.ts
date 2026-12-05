import type { DriftCounts } from '../types.js';

/**
 * Counts Kiro records the adapter did not recognise. Names only, never values,
 * so the counts can go in daemon_heartbeat. `onNew` fires once per new name.
 */
export class KiroDrift {
  private readonly counts: DriftCounts = {
    unknownRecordTypes: 0,
    unknownFields: 0,
    unparsableLines: 0,
    names: {},
  };

  constructor(private readonly onNew: (name: string) => void = () => undefined) {}

  record(name: string): void {
    if (name.startsWith('record:')) this.counts.unknownRecordTypes += 1;
    else this.counts.unknownFields += 1;
    const seen = this.counts.names[name];
    this.counts.names[name] = (seen ?? 0) + 1;
    if (seen === undefined) this.onNew(name);
  }

  unparsable(): void {
    this.counts.unparsableLines += 1;
  }

  snapshot(): DriftCounts {
    return { ...this.counts, names: { ...this.counts.names } };
  }
}
