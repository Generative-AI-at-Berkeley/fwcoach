import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import type { Logger } from '../logger.js';
import type { CredentialProvider, DeviceCredential } from './credential-provider.js';

export const DEVICE_FILE = 'device.json';
export const REGISTER_PATH = '/v1/devices/register';
export const ROTATE_PATH = '/v1/devices/credential';

/** Rotate once less than this share of the credential's lifetime is left. */
const ROTATE_AT_REMAINING = 0.1;

const StoredDevice = z.object({
  device_id: z.string().min(1),
  credential: z.string().min(1),
  /** When we received the credential. With its `exp`, gives the lifetime to rotate against. */
  received_at: z.iso.datetime(),
});
type StoredDevice = z.infer<typeof StoredDevice>;

const RegisterResponse = z.object({ device_id: z.string().min(1), credential: z.string().min(1) });
const RotateResponse = z.object({ credential: z.string().min(1) });

export interface JamfCredentialOptions {
  /** The pipeline's base URL. Registration and rotation paths are relative to it. */
  baseUrl: string;
  /** The one-time credential Jamf installs. Read, never modified or deleted. */
  registrationCredentialPath: string;
  stateDir: string;
  logger: Logger;
  now?: () => Date;
}

/**
 * The device credential flow in docs/contracts/ingest.md: register once with
 * the Jamf-provisioned credential, keep the device credential in
 * stateDir/device.json (mode 0600), and rotate it before it expires. The
 * expiry is the credential's own `exp` claim, never a constant, because its
 * lifetime is still an open question with Freshworks.
 */
export class JamfCredentialProvider implements CredentialProvider {
  private device: StoredDevice | null = null;
  private invalidated = false;
  private readonly now: () => Date;

  constructor(private readonly options: JamfCredentialOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async current(): Promise<DeviceCredential> {
    const device = await this.ensure();
    return { token: device.credential, expiresAt: expiryOf(device.credential) };
  }

  invalidate(): Promise<void> {
    this.invalidated = true;
    return Promise.resolve();
  }

  /** The ID the pipeline assigned at registration. Every event carries it. */
  async deviceId(): Promise<string> {
    return (await this.ensure()).device_id;
  }

  private async ensure(): Promise<StoredDevice> {
    this.device ??= this.load();
    if (this.device === null) return this.save(await this.register());

    if (this.invalidated) {
      this.invalidated = false;
      // The server refused this credential, so rotating with it may be
      // refused too. Registration is the way back in.
      const rotated = await this.rotate(this.device).catch(() => null);
      return this.save(rotated ?? (await this.register()));
    }

    if (this.dueForRotation(this.device)) {
      try {
        return this.save(await this.rotate(this.device));
      } catch (error) {
        // A failed rotation is not fatal while the old credential still works.
        // The next call tries again.
        if (expiryOf(this.device.credential) <= this.now()) throw error;
        this.options.logger.warn({ err: error }, 'credential rotation failed, using current one');
      }
    }
    return this.device;
  }

  private dueForRotation(device: StoredDevice): boolean {
    const received = Date.parse(device.received_at);
    const expires = expiryOf(device.credential).getTime();
    return expires - this.now().getTime() < (expires - received) * ROTATE_AT_REMAINING;
  }

  private async register(): Promise<StoredDevice> {
    const registration = readFileSync(this.options.registrationCredentialPath, 'utf8').trim();
    const body = RegisterResponse.parse(await this.post(REGISTER_PATH, registration));
    this.options.logger.info({ deviceId: body.device_id }, 'device registered');
    return { ...body, received_at: this.now().toISOString() };
  }

  private async rotate(device: StoredDevice): Promise<StoredDevice> {
    const body = RotateResponse.parse(await this.post(ROTATE_PATH, device.credential));
    return { ...device, credential: body.credential, received_at: this.now().toISOString() };
  }

  private async post(path: string, token: string): Promise<unknown> {
    const response = await fetch(new URL(path, this.options.baseUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(
        `Device credential request to ${path} failed with HTTP ${String(response.status)}. Check the Jamf registration credential and FWCOACH_INGEST_URL.`,
      );
    }
    return response.json();
  }

  /** A device file that does not parse is moved aside and the device registers again. */
  private load(): StoredDevice | null {
    const path = join(this.options.stateDir, DEVICE_FILE);
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      const device = StoredDevice.parse(JSON.parse(raw));
      expiryOf(device.credential);
      return device;
    } catch {
      const aside = `${path}.corrupt-${String(Date.now())}`;
      renameSync(path, aside);
      this.options.logger.warn({ movedTo: aside }, 'device file unreadable, moved aside');
      return null;
    }
  }

  /** Write to a temp file and rename, so a crash leaves the old file or the new one, never half. */
  private save(device: StoredDevice): StoredDevice {
    const path = join(this.options.stateDir, DEVICE_FILE);
    const temp = `${path}.tmp`;
    mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    const fd = openSync(temp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify(device));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    this.device = device;
    return device;
  }
}

const JwtClaims = z.object({ exp: z.number() });

/** The `exp` claim of a JWT. The signature is the server's to check, not ours. */
function expiryOf(credential: string): Date {
  try {
    const payload = Buffer.from(credential.split('.')[1] ?? '', 'base64url').toString('utf8');
    return new Date(JwtClaims.parse(JSON.parse(payload)).exp * 1000);
  } catch {
    throw new Error('Device credential has no readable exp claim. The pipeline must issue a JWT.');
  }
}
