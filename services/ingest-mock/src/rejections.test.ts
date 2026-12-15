import { createHash, randomUUID } from 'node:crypto';

import { decodeBatch, encodeBatch, type OtlpLogsRequest } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { agentVersion, decodeRejection, rawRecords } from './rejections.js';

const b64 = (s: string) => Buffer.from(s).toString('base64');

function request(...bytesValues: string[]): OtlpLogsRequest {
  return {
    resourceLogs: [
      {
        resource: { attributes: [{ key: 'service.version', value: { stringValue: '9.9.9' } }] },
        scopeLogs: [
          { logRecords: bytesValues.map((v) => ({ timeUnixNano: '0', body: { bytesValue: v } })) },
        ],
      },
    ],
  };
}

function rejectionsOf(req: OtlpLogsRequest) {
  const raw = rawRecords(req);
  return decodeBatch(req).flatMap((r) => (r.ok ? [] : [decodeRejection(r, raw[r.index] ?? '')]));
}

describe('decodeRejection', () => {
  it('names the reason in the order the decoder checks', () => {
    const id = randomUUID();
    const reasons = rejectionsOf(
      request('not base64!', b64('{not json'), b64('{}'), b64(JSON.stringify({ msg_id: id }))),
    ).map((r) => [r.index, r.reason, r.msgId]);
    expect(reasons).toEqual([
      [0, 'not_base64', null],
      [1, 'not_json', null],
      [2, 'invalid_schema', null],
      // Fails the schema but still has a readable msg_id, kept for matching.
      [3, 'invalid_schema', id],
    ]);
  });

  it('hashes the bytesValue exactly as sent', () => {
    const [rejection] = rejectionsOf(request(b64('{}')));
    const expected = createHash('sha256').update(b64('{}')).digest();
    expect(rejection?.payloadSha256.equals(expected)).toBe(true);
  });

  it('numbers records across resource and scope logs the way decodeBatch does', () => {
    const req = request(b64('{}'));
    req.resourceLogs.push(...request('not base64!', b64('{}')).resourceLogs);
    expect(rejectionsOf(req).map((r) => [r.index, r.reason])).toEqual([
      [0, 'invalid_schema'],
      [1, 'not_base64'],
      [2, 'invalid_schema'],
    ]);
  });
});

describe('agentVersion', () => {
  it('reads service.version from the resource attributes', () => {
    expect(agentVersion(encodeBatch([], { agentVersion: '0.4.2' }))).toBe('0.4.2');
  });

  it('is undefined when no resource names a version', () => {
    expect(agentVersion({ resourceLogs: [{ scopeLogs: [] }] })).toBeUndefined();
  });
});
