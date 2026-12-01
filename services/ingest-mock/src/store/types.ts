import type { DeliveryMessage } from '@fwcoach/contracts';

/** Where an EventStore keeps events. /readyz reports it so tests can tell. */
export const StoreKind = {
  Memory: 'memory',
  Postgres: 'postgres',
} as const;
export type StoreKind = (typeof StoreKind)[keyof typeof StoreKind];

export interface StoreResult {
  inserted: number;
  /** Already stored under the same msg_id. Not an error: this is a retry. */
  duplicates: number;
}

/**
 * Where accepted events go. Idempotent on msg_id: storing the same message
 * twice keeps one copy and reports the second as a duplicate.
 */
export interface EventStore {
  readonly kind: StoreKind;
  store(deviceId: string, messages: readonly DeliveryMessage[]): Promise<StoreResult>;
}
