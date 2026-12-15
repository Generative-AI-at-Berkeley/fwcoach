import { issueCredential, newDeviceId } from './credential.js';
import {
  overlapEnd,
  type AuthenticatedDevice,
  type CredentialPolicy,
  type DeviceRegistry,
  type Registered,
} from './registry.js';

interface StoredCredential {
  deviceId: string;
  expiresAt: Date;
  revoked: boolean;
}

/** For unit tests, and for running ingest-mock without Postgres. */
export class MemoryDeviceRegistry implements DeviceRegistry {
  private readonly byRegistration = new Map<string, string>();
  private readonly credentials = new Map<string, StoredCredential>();

  constructor(private readonly policy: CredentialPolicy) {}

  register(registrationSha256: Buffer, now: Date): Promise<Registered> {
    const key = registrationSha256.toString('hex');
    const deviceId = this.byRegistration.get(key) ?? newDeviceId();
    this.byRegistration.set(key, deviceId);
    for (const stored of this.credentials.values()) {
      if (stored.deviceId === deviceId) stored.revoked = true;
    }
    return Promise.resolve({ deviceId, credential: this.issue(deviceId, now) });
  }

  rotate(credentialSha256: Buffer, now: Date) {
    const stored = this.live(credentialSha256, now);
    if (!stored) return Promise.resolve(null);
    stored.expiresAt = overlapEnd(stored.expiresAt, now, this.policy.overlapSeconds);
    return Promise.resolve(this.issue(stored.deviceId, now));
  }

  authenticate(credentialSha256: Buffer, now: Date): Promise<AuthenticatedDevice | null> {
    const stored = this.live(credentialSha256, now);
    return Promise.resolve(stored ? { deviceId: stored.deviceId, engineerId: null } : null);
  }

  private live(sha256: Buffer, now: Date): StoredCredential | undefined {
    const stored = this.credentials.get(sha256.toString('hex'));
    return stored && !stored.revoked && stored.expiresAt > now ? stored : undefined;
  }

  private issue(deviceId: string, now: Date) {
    const credential = issueCredential(deviceId, now, this.policy.ttlSeconds);
    this.credentials.set(credential.sha256.toString('hex'), {
      deviceId,
      expiresAt: credential.expiresAt,
      revoked: false,
    });
    return credential;
  }
}
