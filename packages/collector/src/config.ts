import { COLLECTOR_IDE, Harness, PipelineIde } from '@fwcoach/contracts';
import { z } from 'zod';

import { ContentLevel } from './policy/content-level.js';

/**
 * Collector configuration, and the only place the collector reads the
 * environment. Every Freshworks-specific value (ingest URL, where Jamf puts
 * the registration credential) arrives here at runtime from the environment
 * or the managed config the Jamf package installs. None of it is ever a
 * default in this file (ADR 0007).
 */
export const CollectorConfig = z.object({
  ingestUrl: z.url(),
  /** Buffer, cursors and credentials. Relative paths resolve against the working directory. */
  stateDir: z.string().min(1),
  /** The pipeline flushes every 5 minutes. Lower it only in tests. */
  flushIntervalSeconds: z.coerce.number().int().min(1).default(300),
  /** Oldest events are evicted past this, and evictions are counted in the heartbeat. */
  bufferMaxBytes: z.coerce
    .number()
    .int()
    .min(1024)
    .default(10 * 1024 * 1024),
  // L2 (prompt text) is not built and needs the privacy review first, so the
  // config refuses it outright rather than accepting it and dropping events.
  contentLevel: z.enum([ContentLevel.L0, ContentLevel.L1]).default(ContentLevel.L1),
  logLevel: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /**
   * The one-time credential Jamf installs with the package. The collector
   * registers with it on first run (docs/contracts/ingest.md).
   */
  registrationCredentialPath: z.string().min(1).optional(),
  /**
   * Device registration and rotation paths, relative to ingestUrl. The
   * defaults are ingest-mock's, which we made up. The real pipeline's paths
   * arrive as configuration (docs/contracts/ingest.md).
   */
  registerPath: z.string().min(1).default('/v1/devices/register'),
  rotatePath: z.string().min(1).default('/v1/devices/credential'),
  /**
   * `source.ide` values to upload. Events with any other value wait in the
   * buffer until this lists them, so it flips once Freshworks accepts a new
   * value (docs/contracts/proposed-fields.md). The default is what the
   * pipeline accepts today, plus the collector's own events: held, the
   * heartbeat would never report, and at one per pass it would crowd real
   * events out of the buffer.
   */
  uploadIdes: z
    .array(z.enum([...Object.values(Harness), COLLECTOR_IDE]))
    .min(1)
    .default([...Object.values(PipelineIde), COLLECTOR_IDE]),
  /**
   * Bearer token for ingest-mock in local development. Used only when no
   * registration credential is configured.
   */
  devToken: z.string().min(1).optional(),
  /**
   * The catalog file that ships with the package (policy/known-catalog.ts).
   * Unset, every skill, command, subagent and MCP name goes out masked.
   */
  catalogPath: z.string().min(1).optional(),
});
export type CollectorConfig = z.infer<typeof CollectorConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CollectorConfig {
  const parsed = CollectorConfig.safeParse({
    ingestUrl: env['FWCOACH_INGEST_URL'],
    stateDir: env['FWCOACH_STATE_DIR'],
    flushIntervalSeconds: env['FWCOACH_FLUSH_INTERVAL_SECONDS'],
    bufferMaxBytes: env['FWCOACH_BUFFER_MAX_BYTES'],
    contentLevel: env['FWCOACH_CONTENT_LEVEL'],
    logLevel: env['FWCOACH_LOG_LEVEL'],
    registrationCredentialPath: env['FWCOACH_REGISTRATION_CREDENTIAL_PATH'],
    registerPath: env['FWCOACH_REGISTER_PATH'],
    rotatePath: env['FWCOACH_ROTATE_PATH'],
    uploadIdes: env['FWCOACH_UPLOAD_IDES']?.split(',').map((ide) => ide.trim()),
    devToken: env['FWCOACH_DEV_TOKEN'],
    catalogPath: env['FWCOACH_CATALOG_PATH'],
  });
  if (!parsed.success) {
    throw new Error(
      `Invalid collector config. Check FWCOACH_* variables.\n${z.prettifyError(parsed.error)}`,
    );
  }
  return parsed.data;
}
