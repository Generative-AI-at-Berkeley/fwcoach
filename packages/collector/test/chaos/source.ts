// The synthetic harness the chaos test collects from: a file of numbered
// lines that the test appends to while the collector runs. Each line becomes
// one sessionStart, so the events the server must end up with follow from the
// lines written, without asking the collector.
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from 'node:fs';

import { EventType, eventId, Harness } from '@fwcoach/contracts';

import type {
  CollectContext,
  CollectResult,
  HarnessAdapter,
  Observation,
} from '../../src/adapters/types.js';

const HARNESS = Harness.ClaudeCode;
const BASE_MS = Date.parse('2026-10-07T00:00:00.000Z');

/** Appends lines numbered `from` to `from + count - 1`, all in one write. */
export function appendLines(path: string, from: number, count: number): void {
  let text = '';
  for (let n = from; n < from + count; n++) text += `${JSON.stringify({ n })}\n`;
  if (text !== '') appendFileSync(path, text);
}

export const sessionIdFor = (n: number) => `chaos-${n}`;

/** The ID line `n` must reach the server under, from the eventId() contract. */
export const expectedEventId = (n: number) =>
  eventId(HARNESS, EventType.SessionStart, sessionIdFor(n), n);

/**
 * Reads complete lines after the byte offset in its cursor. A line the test
 * is still writing has no newline yet and waits for the next pass. Calls
 * `onCollect` first, so the test can time a kill against the pass.
 */
export class ChaosSourceAdapter implements HarnessAdapter {
  readonly harness = HARNESS;

  constructor(
    private readonly path: string,
    private readonly onCollect: () => void,
  ) {}

  detect() {
    return Promise.resolve({ installed: true, formats: ['chaos-lines'], warnings: [] });
  }

  collect({ since }: CollectContext): Promise<CollectResult> {
    this.onCollect();
    const offset = Number(since?.['offset'] ?? 0);
    const fd = openSync(this.path, 'r');
    let text: string;
    try {
      const chunk = Buffer.alloc(fstatSync(fd).size - offset);
      readSync(fd, chunk, 0, chunk.length, offset);
      text = chunk.toString('utf8');
    } finally {
      closeSync(fd);
    }
    const complete = text.slice(0, text.lastIndexOf('\n') + 1);
    const observations = complete
      .split('\n')
      .filter((line) => line !== '')
      .map((line): Observation => {
        const { n } = JSON.parse(line) as { n: number };
        return {
          type: EventType.SessionStart,
          occurredAt: new Date(BASE_MS + n * 1000).toISOString(),
          sourceKey: [sessionIdFor(n), n],
          msg: 'session started',
          session: { sessionId: sessionIdFor(n) },
          data: {},
        };
      });
    return Promise.resolve({
      observations,
      cursor: { offset: offset + Buffer.byteLength(complete) },
    });
  }
}
