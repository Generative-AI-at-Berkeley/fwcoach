import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';

/**
 * Device credentials are JWTs so the collector can read `exp` from them, as
 * it will from the real pipeline's. The mock never verifies the signature: it
 * authenticates by looking up the SHA-256 of the whole token, which is all it
 * stores. The signing key is random per process, so nothing here is a secret
 * worth configuring.
 */
const signingKey = randomBytes(32);

export interface IssuedCredential {
  token: string;
  sha256: Buffer;
  issuedAt: Date;
  expiresAt: Date;
}

export function issueCredential(deviceId: string, now: Date, ttlSeconds: number): IssuedCredential {
  // Whole seconds, as JWT times are, so `exp` and expires_at agree exactly.
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + ttlSeconds;
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ sub: deviceId, iat, exp, jti: randomUUID() }));
  const signature = createHmac('sha256', signingKey).update(`${header}.${payload}`).digest();
  const token = `${header}.${payload}.${signature.toString('base64url')}`;
  return {
    token,
    sha256: sha256(token),
    issuedAt: new Date(iat * 1000),
    expiresAt: new Date(exp * 1000),
  };
}

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** The token from `Authorization: Bearer <token>`, or null. */
export function bearer(header: string | undefined): string | null {
  return /^Bearer (\S+)$/.exec(header ?? '')?.[1] ?? null;
}

/** A new device ID, in the payload document's opaque `dev_` style. */
export function newDeviceId(): string {
  return `dev_${randomBytes(10).toString('hex')}`;
}

function base64url(json: string): string {
  return Buffer.from(json).toString('base64url');
}
