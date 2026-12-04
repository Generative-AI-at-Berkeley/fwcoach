import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

import { EventType, Harness, TelemetryEvent } from '@fwcoach/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { Observation } from '../adapters/types.js';
import { normalize, NormalizeError } from './normalizer.js';

// One valid `data` per event type, from the contract's own fixtures.
const require = createRequire(import.meta.url);
const fixtureDir = dirname(require.resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'));
const validData = readdirSync(fixtureDir).map((file) => {
  const event = JSON.parse(readFileSync(`${fixtureDir}/${file}`, 'utf8')) as TelemetryEvent;
  return { type: event.event_type, data: event.data };
});

const time = fc
  .date({ min: new Date('2020-01-01'), max: new Date('2035-01-01'), noInvalidDate: true })
  .map((d) => d.toISOString());
const folder = fc.string({ minLength: 1 }).filter((s) => !/[\\/]/.test(s));
const harness = fc.constantFrom(...Object.values(Harness));
const subagent = fc.oneof(
  fc.record({ parentSessionId: fc.string(), subagentId: fc.string() }),
  fc.record({ subagentId: fc.string(), orphan: fc.constant(true as const) }),
);
const credits = fc.record({
  amount: fc.double({ min: 0, max: 1e6, noNaN: true }),
  unit: fc.string(),
  source: fc.string(),
  spent_at: time,
});

/** Observations an adapter could build correctly: valid data, any shared fields. */
const validObservation: fc.Arbitrary<Observation> = fc
  .record(
    {
      sample: fc.constantFrom(...validData),
      occurredAt: time,
      sourceKey: fc.array(fc.oneof(fc.string(), fc.integer()), { minLength: 1, maxLength: 4 }),
      msg: fc.string(),
      session: fc.record(
        {
          sessionId: fc.option(fc.string()),
          conversationId: fc.option(fc.string()),
          promptId: fc.option(fc.string()),
          source: fc.option(fc.string()),
        },
        { requiredKeys: ['sessionId'] },
      ),
      subagent,
      model: fc.record({ name: fc.option(fc.string()), id: fc.option(fc.string()) }),
      repoName: fc.option(folder),
      harnessVersion: fc.string(),
      credits,
    },
    { requiredKeys: ['sample', 'occurredAt', 'sourceKey', 'msg', 'session'] },
  )
  .map(({ sample, ...rest }) => ({ ...rest, type: sample.type, data: sample.data }));

/** Anything at all in the places an adapter bug would put it. */
const anyObservation: fc.Arbitrary<Observation> = fc
  .tuple(
    validObservation,
    fc.constantFrom(...Object.values(EventType)),
    fc.oneof(fc.string(), time),
    fc.option(fc.string()),
    fc.dictionary(fc.string(), fc.jsonValue()),
  )
  .map(([o, type, occurredAt, repoName, data]) => ({ ...o, type, occurredAt, repoName, data }));

const context = (h: Harness) => ({
  harness: h,
  harnessVersion: null,
  agentVersion: '0.1.0',
  deviceId: 'dev_PROP',
});

describe('normalize properties', () => {
  it('turns every correctly built observation into a schema-valid event', () => {
    fc.assert(
      fc.property(validObservation, harness, (obs, h) => {
        const event = normalize(obs, context(h));
        expect(TelemetryEvent.safeParse(event).success).toBe(true);
      }),
    );
  });

  it('gives a schema-valid event or a NormalizeError for anything else, never another failure', () => {
    fc.assert(
      fc.property(anyObservation, harness, (obs, h) => {
        try {
          expect(TelemetryEvent.safeParse(normalize(obs, context(h))).success).toBe(true);
        } catch (error) {
          expect(error).toBeInstanceOf(NormalizeError);
          expect((error as NormalizeError).paths.length).toBeGreaterThan(0);
        }
      }),
    );
  });

  it('is deterministic: the same observation always gives the same event', () => {
    fc.assert(
      fc.property(validObservation, harness, (obs, h) => {
        expect(normalize(obs, context(h))).toEqual(normalize(obs, context(h)));
      }),
    );
  });
});
