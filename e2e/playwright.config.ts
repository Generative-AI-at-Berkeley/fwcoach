import { defineConfig, devices } from '@playwright/test';

import { loadConfig } from './config.js';

// Off the dev port, so a running `pnpm dev:dashboard` is never mistaken for the build under test.
const port = Number(process.env['SMOKE_PORT'] ?? 3100);
const { dashboardUrl } = loadConfig();

/**
 * Dashboard checks. By default in mock mode: build first with `pnpm --filter
 * @fwcoach/dashboard... build`, then `pnpm --filter @fwcoach/e2e test:dashboard`.
 * With DASHBOARD_URL set, the view checks run against that dashboard and the
 * stack behind it, and the smoke test, which visits mock IDs, is left out.
 * Vitest never picks these up: its e2e project only matches *.e2e.test.ts.
 */
export default defineConfig({
  testDir: './dashboard',
  testMatch: '**/*.spec.ts',
  ...(dashboardUrl && { testIgnore: '**/smoke.spec.ts' }),
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? [['github'], ['list']] : 'list',
  use: { baseURL: dashboardUrl ?? `http://localhost:${port}`, trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
  ],
  ...(!dashboardUrl && {
    webServer: {
      command: `pnpm --filter @fwcoach/dashboard exec next start --port ${port}`,
      url: `http://localhost:${port}/api/session`,
      reuseExistingServer: !process.env['CI'],
      timeout: 60_000,
      // Blank API settings put the dashboard in mock mode (apps/dashboard/src/config/server.ts).
      env: { API_BASE_URL: '', DASHBOARD_DEV_ENGINEER: '', DASHBOARD_DEV_ORG_UNIT: '' },
    },
  }),
});
