import type { CredentialPolicy } from '../config.js';
import type { IssuedCredential } from './credential.js';

export type { CredentialPolicy };

/**
 * Where devices and their credential hashes live. Never the tokens: a
 * registry sees only SHA-256 hashes, and returns a token only when it has
 * just issued it.
 */
export interface DeviceRegistry {
  /**
   * Finds or creates the device for a registration credential, revokes its
   * live credentials and issues a new one. The same registration credential
   * always maps to the same device.
   */
  register(registrationSha256: Buffer, now: Date): Promise<Registered>;
  /**
   * Issues the next credential for the device holding a live one, and cuts
   * the presented credential's lifetime to the overlap. Null when the
   * presented credential is unknown, expired or revoked.
   */
  rotate(credentialSha256: Buffer, now: Date): Promise<IssuedCredential | null>;
}

export interface Registered {
  deviceId: string;
  credential: IssuedCredential;
}

/** The end of the overlap: the sooner of the old expiry and now plus the overlap. */
export function overlapEnd(expiresAt: Date, now: Date, overlapSeconds: number): Date {
  return new Date(Math.min(expiresAt.getTime(), now.getTime() + overlapSeconds * 1000));
}
