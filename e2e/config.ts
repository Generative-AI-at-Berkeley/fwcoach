import { z } from 'zod';

/**
 * Where the e2e runner finds the compose stack. The defaults are the ports
 * and the local owner account docker-compose.yml publishes, which is what
 * CI's e2e job runs against with no variables set.
 */
export const E2eConfig = z.object({
  ingestUrl: z.url().default('http://localhost:4318'),
  apiUrl: z.url().default('http://localhost:8080'),
  /**
   * The owner account, so checks read every row past row-level security.
   * Never point a service at it.
   */
  databaseUrl: z
    .string()
    .startsWith('postgres')
    .default('postgres://fwcoach:fwcoach@localhost:5432/fwcoach?sslmode=disable'),
});
export type E2eConfig = z.infer<typeof E2eConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): E2eConfig {
  const parsed = E2eConfig.safeParse({
    ingestUrl: env['INGEST_URL'],
    apiUrl: env['API_URL'],
    databaseUrl: env['DATABASE_URL'],
  });
  if (!parsed.success) {
    throw new Error(
      `Invalid e2e config. Check INGEST_URL, API_URL and DATABASE_URL.\n${z.prettifyError(parsed.error)}`,
    );
  }
  return parsed.data;
}
