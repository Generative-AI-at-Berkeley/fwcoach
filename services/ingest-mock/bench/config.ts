import { z } from 'zod';

/** The only place the bench reads the environment. See docs/runbooks/ingest-load.md. */
export const BenchConfig = z.object({
  ingestUrl: z.url(),
  /** Concurrent devices, one connection each. BE-1 acceptance: 20. */
  devices: z.coerce.number().int().min(1).default(20),
  /** Events per batch. The collector's cap, and BE-1's acceptance size. */
  batchSize: z.coerce.number().int().min(1).max(500).default(500),
  durationSeconds: z.coerce.number().int().min(1).default(30),
  /**
   * Batches per second across all devices. Unset means closed loop: each
   * device sends its next batch as soon as the last is answered, which
   * measures the machine's capacity more than latency.
   */
  rate: z.coerce.number().positive().optional(),
  /** BE-1 acceptance: a 500-event batch acknowledged in under 200 ms p95. */
  p95BudgetMs: z.coerce.number().positive().default(200),
});
export type BenchConfig = z.infer<typeof BenchConfig>;

export function loadBenchConfig(env: NodeJS.ProcessEnv = process.env): BenchConfig {
  const parsed = BenchConfig.safeParse({
    ingestUrl: env['INGEST_URL'] ?? `http://localhost:${env['INGEST_PORT'] ?? '4318'}`,
    devices: env['BENCH_DEVICES'],
    batchSize: env['BENCH_BATCH_SIZE'],
    durationSeconds: env['BENCH_DURATION_SECONDS'],
    rate: env['BENCH_RATE'],
    p95BudgetMs: env['BENCH_P95_BUDGET_MS'],
  });
  if (!parsed.success) throw new Error(`Invalid bench config.\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
