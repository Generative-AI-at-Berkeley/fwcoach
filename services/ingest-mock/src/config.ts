import { z } from 'zod';

const millis = z.coerce.number().int().nonnegative();

/** HTTP server timeouts, same meaning as the API's (services/api/src/config.ts). */
export const ServerTimeouts = z.object({
  requestTimeoutMs: millis.default(30_000),
  connectionTimeoutMs: millis.default(60_000),
  keepAliveTimeoutMs: millis.default(72_000),
});
export type ServerTimeouts = z.infer<typeof ServerTimeouts>;

/**
 * Ingest limits. The real pipeline's numbers are unknown (docs/contracts/
 * ingest.md, open questions), so these are configuration with defaults that
 * fit a 5-minute flush.
 */
export const IngestLimits = z.object({
  /** Uploads a device may make per minute once its burst is spent. */
  ratePerMinute: z.coerce.number().positive().default(6),
  /** Uploads a device may make back to back, e.g. a backlog after time offline. */
  rateBurst: z.coerce.number().int().positive().default(20),
  /** Largest single record (base64 bytesValue), in bytes. Larger is too_large. */
  maxRecordBytes: z.coerce.number().int().positive().default(65_536),
});
export type IngestLimits = z.infer<typeof IngestLimits>;

/**
 * Device credential lifetimes. The real pipeline's are unknown: described as
 * rotating daily, but the daemon_heartbeat example implies longer. The
 * collector reads `exp` from each credential, so either works.
 */
export const CredentialPolicy = z.object({
  ttlSeconds: z.coerce.number().int().positive().default(86_400),
  /** How long a rotated-away credential still works, for an upload already in flight. */
  overlapSeconds: z.coerce.number().int().nonnegative().default(900),
});
export type CredentialPolicy = z.infer<typeof CredentialPolicy>;

/** The only place ingest-mock reads the environment. */
export const IngestConfig = z.object({
  port: z.coerce.number().int().default(4318),
  /** The ingest login (fwcoach_ingest_svc), not the owner or the API's. Unset means in-memory storage. */
  databaseUrl: z.string().startsWith('postgres').optional(),
  /** /metrics listener. Localhost by default, so it is never on the public interface. */
  metricsHost: z.string().min(1).default('127.0.0.1'),
  metricsPort: z.coerce.number().int().default(9465),
  timeouts: ServerTimeouts,
  limits: IngestLimits,
  credentials: CredentialPolicy,
  /**
   * Fixed tokens accepted on /v1/logs without the device flow, for local
   * development until the collector registers (AG-1). Empty by default.
   * Each maps to a device ID derived from a hash of the token, with no
   * engineer. docker-compose.yml sets the collector's dev token.
   */
  devTokens: z
    .string()
    .default('')
    .transform((list) =>
      list
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    ),
  /** How long shutdown may take before the process exits anyway. */
  shutdownTimeoutMs: z.coerce.number().int().positive().default(10_000),
});
export type IngestConfig = z.infer<typeof IngestConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): IngestConfig {
  const parsed = IngestConfig.safeParse({
    port: env['INGEST_PORT'],
    databaseUrl: env['INGEST_DATABASE_URL'],
    metricsHost: env['INGEST_METRICS_HOST'],
    metricsPort: env['INGEST_METRICS_PORT'],
    timeouts: {
      requestTimeoutMs: env['INGEST_REQUEST_TIMEOUT_MS'],
      connectionTimeoutMs: env['INGEST_CONNECTION_TIMEOUT_MS'],
      keepAliveTimeoutMs: env['INGEST_KEEP_ALIVE_TIMEOUT_MS'],
    },
    limits: {
      ratePerMinute: env['INGEST_RATE_PER_MINUTE'],
      rateBurst: env['INGEST_RATE_BURST'],
      maxRecordBytes: env['INGEST_MAX_RECORD_BYTES'],
    },
    credentials: {
      ttlSeconds: env['INGEST_CREDENTIAL_TTL_SECONDS'],
      overlapSeconds: env['INGEST_CREDENTIAL_OVERLAP_SECONDS'],
    },
    devTokens: env['INGEST_DEV_TOKENS'],
    shutdownTimeoutMs: env['INGEST_SHUTDOWN_TIMEOUT_MS'],
  });
  if (!parsed.success) throw new Error(`Invalid ingest config.\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
