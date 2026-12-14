/**
 * Joins `path` onto `base` keeping any path prefix on `base`, so
 * `https://host/telemetry` and `/v1/logs` give `https://host/telemetry/v1/logs`.
 * `new URL(path, base)` alone would drop the prefix.
 */
export function endpoint(base: string, path: string): string {
  return new URL(path.replace(/^\/+/, ''), base.endsWith('/') ? base : `${base}/`).toString();
}
