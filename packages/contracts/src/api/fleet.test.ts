import { describe, expect, it } from 'vitest';

import { RejectionReason } from './fleet.js';

describe('RejectionReason', () => {
  // Must match the ingest_rejection_reason check in
  // the latest migration that sets it
  // (db/migrations/20261207000000_ingest_rejection_out_of_window.sql). A reason the database
  // stores but the contract lacks makes fleet health fail to parse.
  it('lists every reason app.ingest_rejection accepts', () => {
    expect([...RejectionReason.options].sort()).toEqual([
      'invalid_schema',
      'not_base64',
      'not_json',
      'out_of_window',
      'too_large',
    ]);
  });

  it('parses not_json, the reason for base64 that is not JSON', () => {
    expect(RejectionReason.parse('not_json')).toBe('not_json');
  });
});
