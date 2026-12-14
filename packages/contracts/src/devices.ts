import { z } from 'zod';

/**
 * The device flow the collector reuses (docs/contracts/ingest.md, agreed on
 * #59). These paths are the mock's invention; the real pipeline's are
 * configuration.
 *
 * Both calls send `Authorization: Bearer <credential>` and an empty JSON
 * body. Register presents the Jamf-provisioned registration credential;
 * rotate presents the current device credential. Either answers 401 when
 * the credential is unknown, expired or revoked.
 */
export const DEVICE_REGISTER_PATH = '/v1/devices/register';
export const DEVICE_CREDENTIAL_PATH = '/v1/devices/credential';

/**
 * A device credential is a JWT. Read its lifetime from `exp`, never assume
 * one. The collector rotates once 10% of the lifetime is left.
 */
const credential = z.string().min(1);

/** 200 from register. Registering again with the same registration credential returns the same device_id. */
export const DeviceRegistration = z.object({ device_id: z.string().min(1), credential });
export type DeviceRegistration = z.infer<typeof DeviceRegistration>;

/** 200 from rotate. The credential presented stays valid for a short overlap, then expires. */
export const DeviceCredentialRotation = z.object({ credential });
export type DeviceCredentialRotation = z.infer<typeof DeviceCredentialRotation>;
