import { createHash } from 'node:crypto';

import { api, type DecodedRecord, type OtlpLogsRequest } from '@fwcoach/contracts';
import { z } from 'zod';

import type { Rejection } from './store/types.js';

const RejectionReason = api.RejectionReason.enum;

/** Every record's bytesValue, in the order decodeBatch numbers them. */
export function rawRecords(request: OtlpLogsRequest): string[] {
  return request.resourceLogs.flatMap((r) =>
    r.scopeLogs.flatMap((s) => s.logRecords.map((l) => l.body.bytesValue)),
  );
}

/** The collector version, from the service.version resource attribute. */
export function agentVersion(request: OtlpLogsRequest): string | undefined {
  for (const r of request.resourceLogs) {
    const attr = r.resource?.attributes.find((a) => a.key === 'service.version');
    if (attr?.value.stringValue !== undefined) return attr.value.stringValue;
  }
  return undefined;
}

/**
 * A rejection row for a record decodeBatch refused. decodeBatch reports a
 * message, not a reason, so this repeats its checks in the same order to name
 * the reason: not base64, then not JSON, then not a valid message. The hash is
 * of the bytesValue exactly as sent, so a collector can match a rejection to
 * its buffer by hashing what it sent.
 */
export function decodeRejection(record: DecodedRecord & { ok: false }, raw: string): Rejection {
  const base = { index: record.index, payloadSha256: sha256(raw) };
  if (!z.base64().safeParse(raw).success) {
    return { ...base, reason: RejectionReason.not_base64, msgId: null };
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  } catch {
    return { ...base, reason: RejectionReason.not_json, msgId: null };
  }
  // A message that fails the schema may still carry a readable msg_id, which
  // helps match the rejection to the collector's buffer.
  const msgId = z.object({ msg_id: z.uuid() }).safeParse(json);
  return {
    ...base,
    reason: RejectionReason.invalid_schema,
    msgId: msgId.success ? msgId.data.msg_id : null,
  };
}

/** A rejection row for a record over the size limit. */
export function tooLargeRejection(index: number, raw: string): Rejection {
  return { index, reason: RejectionReason.too_large, msgId: null, payloadSha256: sha256(raw) };
}

// U+0000, a high surrogate not followed by a low one, or a low surrogate not
// preceded by a high one. No `u` flag, so the pattern sees UTF-16 code units.
// eslint-disable-next-line no-control-regex
const UNSTORABLE = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * True when a decoded message holds text Postgres cannot store: U+0000, which
 * text and jsonb refuse, or a lone UTF-16 surrogate, which jsonb refuses. Both
 * are valid JSON, so the schema passes them, but the insert would fail the
 * whole batch.
 */
export function hasUnstorableText(value: unknown): boolean {
  if (typeof value === 'string') return UNSTORABLE.test(value);
  if (Array.isArray(value)) return value.some(hasUnstorableText);
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => hasUnstorableText(k) || hasUnstorableText(v));
  }
  return false;
}

/** A rejection row for a decoded message Postgres could not store. */
export function unstorableRejection(index: number, msgId: string, raw: string): Rejection {
  return { index, reason: RejectionReason.invalid_schema, msgId, payloadSha256: sha256(raw) };
}

/** A rejection row for a decoded message dated outside the window. */
export function windowRejection(index: number, msgId: string, raw: string): Rejection {
  return { index, reason: RejectionReason.out_of_window, msgId, payloadSha256: sha256(raw) };
}

function sha256(raw: string): Buffer {
  return createHash('sha256').update(raw, 'utf8').digest();
}
