import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import type { Logger } from '../logger.js';
import { endpoint } from '../upload/endpoint.js';
import { post } from '../upload/post.js';
import type { CredentialProvider, DeviceCredential } from './credential-provider.js';

export const DEVICE_FILE = 'device.json';

/** Rotate once less than this share of the credential's lifetime is left. */
const ROTATE_AT_REMAINING = 0.1;

/**
 * Each registration mints a device_id. If ingest keeps refusing the
 * credential while registration accepts, re-registering on every retry would
 * create a new device each backoff cycle, so a refused device waits this long
 * after its last registration before registering again.
 */
const REGISTER_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const StoredDevice = z.object({
  device_id: z.string().min(1),
  credential: z.string().min(1),
  /** When we received the credential. With its `exp`, gives the lifetime to rotate against. */
  received_at: z.iso.datetime(),
  /** Kept on disk so a restart does not reset the registration cooldown. */
  registered_at: z.iso.datetime(),
});
type StoredDevice = z.infer<typeof StoredDevice>;

const RegisterResponse = z.object({ device_id: z.string().min(1), credential: z.string().min(1) });
const RotateResponse = z.object({ credential: z.string().min(1) });

/**
 * The device ID from the last registration, for `--dry-run`, which must not
 * register, rotate or move a file aside. Null before the first registration
 * or when the file does not parse.
 */
export function readDeviceId(stateDir: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(join(stateDir, DEVICE_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    return StoredDevice.parse(JSON.parse(raw)).device_id;
  } catch {
    return null;
  }
}

export interface JamfCredentialOptions {
  /** The pipeline's base URL. Registration and rotation paths are relative to it. */
  baseUrl: string;
  registerPath: string;
  rotatePath: string;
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
  /** Shared by concurrent callers, so a first run registers once and a rotation runs once. */
  private pending: Promise<StoredDevice> | null = null;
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

  /**
   * The ID the pipeline assigned at registration. Every event carries it.
   * Read from device.json without rotating, so an offline device with an
   * expired credential keeps collecting and builds a backlog.
   */
  async deviceId(): Promise<string> {
    this.device ??= this.load();
    return (this.device ?? (await this.ensure())).device_id;
  }

  private ensure(): Promise<StoredDevice> {
    this.pending ??= this.refresh().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async refresh(): Promise<StoredDevice> {
    this.device ??= this.load();
    if (this.device === null) return this.save(await this.register());

    if (this.invalidated) {
      // Cleared only on success, so after a failed rotation the next call
      // tries again instead of handing out the refused credential.
      const device = this.save(await this.rotateOrRegister(this.device));
      this.invalidated = false;
      return device;
    }

    if (this.dueForRotation(this.device)) {
      try {
        return this.save(await this.rotateOrRegister(this.device));
      } catch (error) {
        // A failed rotation is not fatal while the old credential still works.
        // The next call tries again.
        if (expiryOf(this.device.credential) <= this.now()) throw error;
        this.options.logger.warn({ err: error }, 'credential rotation failed, using current one');
      }
    }
    return this.device;
  }

  /**
   * Registers again only when the pipeline refuses the credential. A timeout
   * or 5xx is rethrown, because registering then may spend a single-use
   * registration credential. The mock returns the same device_id for the same
   * registration credential; the real pipeline has not said. Within the cooldown
   * after the last registration the refusal is surfaced instead.
   */
  private async rotateOrRegister(device: StoredDevice): Promise<StoredDevice> {
    try {
      return await this.rotate(device);
    } catch (error) {
      if (!(error instanceof RefusedError)) throw error;
      const allowedAt = Date.parse(device.registered_at) + REGISTER_COOLDOWN_MS;
      if (this.now().getTime() < allowedAt)
        throw new RegistrationCooldownError(new Date(allowedAt));
      return this.register();
    }
  }

  private dueForRotation(device: StoredDevice): boolean {
    const received = Date.parse(device.received_at);
    const expires = expiryOf(device.credential).getTime();
    return expires - this.now().getTime() < (expires - received) * ROTATE_AT_REMAINING;
  }

  private async register(): Promise<StoredDevice> {
    const registration = readFileSync(this.options.registrationCredentialPath, 'utf8').trim();
    const body = RegisterResponse.parse(await this.post(this.options.registerPath, registration));
    this.options.logger.info({ deviceId: body.device_id }, 'device registered');
    const now = this.now().toISOString();
    return { ...body, received_at: now, registered_at: now };
  }

  private async rotate(device: StoredDevice): Promise<StoredDevice> {
    const body = RotateResponse.parse(await this.post(this.options.rotatePath, device.credential));
    return { ...device, credential: body.credential, received_at: this.now().toISOString() };
  }

  private async post(path: string, token: string): Promise<unknown> {
    const response = await post(
      endpoint(this.options.baseUrl, path),
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      '{}',
      60_000,
    );
    if (response.status < 200 || response.status >= 300) {
      const message = `Device credential request to ${path} failed with HTTP ${String(response.status)}. Check the Jamf registration credential, FWCOACH_INGEST_URL, FWCOACH_REGISTER_PATH and FWCOACH_ROTATE_PATH.`;
      throw response.status === 401 || response.status === 403
        ? new RefusedError(message)
        : new Error(message);
    }
    return JSON.parse(response.body);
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

  /**
   * Write to a temp file and rename, so a crash leaves the old file or the new
   * one, never half. A leftover temp file is removed first because `open` sets
   * the mode only when it creates the file, and a 0644 leftover would carry
   * over to device.json.
   */
  private save(device: StoredDevice): StoredDevice {
    const { stateDir } = this.options;
    const path = join(stateDir, DEVICE_FILE);
    const temp = `${path}.tmp`;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    rmSync(temp, { force: true });
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify(device));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    // The rename is durable only once the directory entry is on disk.
    const dir = openSync(stateDir, 'r');
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
    this.device = device;
    return device;
  }
}

/** The pipeline answered 401 or 403: it no longer accepts the credential sent. */
class RefusedError extends Error {}

/**
 * The pipeline refused the device credential, and the device registered too
 * recently to register again. Retryable: once `allowedAt` passes, the next
 * call registers.
 */
export class RegistrationCooldownError extends Error {
  override readonly name = 'RegistrationCooldownError';

  constructor(readonly allowedAt: Date) {
    super(
      `Device credential refused, and the device registered too recently to register again before ${allowedAt.toISOString()}. Check FWCOACH_INGEST_URL and that the pipeline accepts this device.`,
    );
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
