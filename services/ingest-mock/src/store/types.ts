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
  /** False when the store cannot take a batch right now. /readyz reports it. */
  ready(): Promise<boolean>;
}

/**
 * The store is down (database unreachable, shutting down, out of
 * connections), not broken. The app answers 503 so the collector keeps the
 * batch and retries. Any other store error is a bug and answers 500.
 */
export class StoreUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('Event store unavailable.', options);
    this.name = 'StoreUnavailableError';
  }
}
