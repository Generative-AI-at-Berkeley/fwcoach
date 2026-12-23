import { z } from 'zod';

/**
 * The only place the demo script reads the environment. The port variables
 * are the same ones docker-compose.yml reads, so a remapped port moves both
 * the container and the URL the script probes.
 */
export const DemoConfig = z.object({
  postgresPort: z.coerce.number().int().default(5432),
  ingestPort: z.coerce.number().int().default(4318),
  apiPort: z.coerce.number().int().default(8080),
  dashboardPort: z.coerce.number().int().default(3000),
  /** Seed for the synthetic org and traffic. Same seed, same data. */
  seed: z.coerce.number().int().default(1),
  /** Days of traffic, ending yesterday. Trend charts need more than one. */
  days: z.coerce.number().int().min(1).max(60).default(14),
  /**
   * The compose project name. Two demos with distinct names and distinct
   * ports run side by side without sharing containers or volumes.
   */
  project: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9_-]*$/,
      'Use lowercase letters, digits, dashes and underscores, starting with a letter or digit.',
    )
    .default('fwcoach-demo'),
});
export type DemoConfig = z.infer<typeof DemoConfig>;

/** What child processes inherit, so docker compose reads the same port variables. */
export function inheritedEnv(): NodeJS.ProcessEnv {
  return { ...process.env };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): DemoConfig {
  const parsed = DemoConfig.safeParse({
    postgresPort: env['POSTGRES_PORT'],
    ingestPort: env['INGEST_PORT'],
    apiPort: env['API_PORT'],
    dashboardPort: env['DASHBOARD_PORT'],
    seed: env['DEMO_SEED'],
    days: env['DEMO_DAYS'],
    project: env['DEMO_PROJECT'],
  });
  if (!parsed.success) {
    throw new Error(
      `Invalid demo config. Check the *_PORT, DEMO_SEED, DEMO_DAYS and DEMO_PROJECT variables.\n${z.prettifyError(parsed.error)}`,
    );
  }
  return parsed.data;
}
