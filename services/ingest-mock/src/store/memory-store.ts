import type { DeliveryMessage } from '@fwcoach/contracts';

import { StoreKind, type EventStore, type StoreResult } from './types.js';

/** For unit tests, and for running ingest-mock without Postgres. */
export class MemoryEventStore implements EventStore {
  readonly kind = StoreKind.Memory;
  readonly messages = new Map<string, DeliveryMessage>();

  store(_deviceId: string, messages: readonly DeliveryMessage[]): Promise<StoreResult> {
    let inserted = 0;
    for (const message of messages) {
      if (this.messages.has(message.msg_id)) continue;
      this.messages.set(message.msg_id, message);
      inserted++;
    }
    return Promise.resolve({ inserted, duplicates: messages.length - inserted });
  }

  ready(): Promise<boolean> {
    return Promise.resolve(true);
  }
}
