import { api } from '@fwcoach/contracts';
import { expect, type Locator, type Page, test } from '@playwright/test';

import { loadConfig } from '../config.js';

/**
 * One check per view from spec 7.6. Each reads the response the page itself
 * received through the proxy and expects those numbers on screen, so a view
 * cannot drift from the API for the same range. A second pass nulls fields in
 * that response and expects "Not measured" or "Not priced".
 *
 * In mock mode by default. With DASHBOARD_URL set they run against the real
 * API behind that dashboard, so checks branch on what the response holds,
 * never on which mode they are in, except where they say so.
 *
 * The formatters are written out here on purpose. Importing the dashboard's
 * would only prove it agrees with itself.
 */
const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});
const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 0 });

const ON_STACK = loadConfig().dashboardUrl !== undefined;

const NOT_MEASURED = 'Not measured';
const NOT_PRICED = 'Not priced';

const HARNESS_LABEL: Record<string, string> = {
  'claude-code': 'Claude Code',
  cursor: 'Cursor IDE',
  'cursor-agent': 'Cursor Agent',
  kiro: 'Kiro',
};

const share = (part: number, whole: number) =>
  whole === 0 ? NOT_MEASURED : percent.format(part / whole);
const cents = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
// Under $100 a cost reads to the cent, and a priced cost under a cent never reads "$0".
const cost = (value: number | null) => {
  if (value === null) return NOT_PRICED;
  if (value > 0 && value < 0.005) return '<$0.01';
  return value !== 0 && Math.abs(value) < 100 ? cents.format(value) : usd.format(value);
};
const centsOf = (decimal: string) =>
  Number(decimal) > 0 && Number(decimal) < 0.005 ? '<$0.01' : cents.format(Number(decimal));
const band = (from: number, to: number) =>
  from === to ? integer.format(from) : `${integer.format(from)} to ${integer.format(to)}`;

interface Ranged {
  range: { to: string };
}

/**
 * Opens `url` and returns what it fetched from `apiPath` for the period on
 * screen. Views also fetch the period before, to compare, so the response
 * with the later range is the current one.
 */
async function open<T extends Ranged>(
  page: Page,
  url: string,
  apiPath: RegExp,
  parse: (body: unknown) => T,
): Promise<T> {
  const bodies: Promise<unknown>[] = [];
  page.on('response', (response) => {
    if (apiPath.test(new URL(response.url()).pathname) && response.ok()) {
      bodies.push(response.json());
    }
  });
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  const parsed = (await Promise.all(bodies)).map(parse);
  const current = parsed.sort((a, b) => b.range.to.localeCompare(a.range.to))[0];
  if (!current) throw new Error(`${url} never fetched ${String(apiPath)}.`);
  return current;
}

/** Rewrites every response from `apiPath` before the page sees it. */
async function rewrite(
  page: Page,
  apiPath: RegExp,
  change: (body: Record<string, unknown>) => void,
): Promise<void> {
  await page.route(
    (url) => apiPath.test(url.pathname),
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      change(body);
      await route.fulfill({ response, json: body });
    },
  );
}

/** The KPI card with this label. KPI cards come before the widget cards. */
function kpi(page: Page, label: string): Locator {
  return page
    .locator('.fw-card')
    .filter({ has: page.getByText(label, { exact: true }) })
    .first();
}

function row(page: Page, name: string): Locator {
  return page.getByRole('row').filter({ hasText: name });
}

/** leader-view.tsx shows teams eight to a page, in name order. */
const TEAMS_PER_PAGE = 8;
function firstPage<T extends { managerName: string }>(teams: readonly T[]): T[] {
  return [...teams]
    .sort((a, b) => a.managerName.localeCompare(b.managerName))
    .slice(0, TEAMS_PER_PAGE);
}

const SKILLS = /^\/api\/v1\/skills\/adoption$/;
const ORG = /^\/api\/v1\/org\/[^/]+\/overview$/;
const ORG_TREND = /^\/api\/v1\/org\/[^/]+\/trend$/;
const LEADER = /^\/api\/v1\/leaders\/[^/]+\/rollup$/;
const PRACTICE = /^\/api\/v1\/practice\/health$/;

test('the dashboard is in the mode these checks expect', async ({ request }) => {
  const session = (await (await request.get('/api/session')).json()) as { mode: string };
  expect(session.mode).toBe(ON_STACK ? 'api' : 'mock');
});

test.describe('numbers match the API', () => {
  test('skill adoption', async ({ page }) => {
    const data = await open(page, '/skills', SKILLS, (body) => api.SkillAdoption.parse(body));
    const t = data.totals;
    if (data.skills.length === 0) {
      // Nothing installed is an empty state, not a row of zeros.
      await expect(page.getByText('No shared skills yet')).toBeVisible();
      await expect(kpi(page, 'Engineers using skills')).toHaveCount(0);
      return;
    }

    const using = kpi(page, 'Engineers using skills');
    await expect(using).toContainText(share(t.engineersUsingSkills, t.engineersInScope));
    await expect(using).toContainText(
      `${integer.format(t.engineersUsingSkills)} of ${integer.format(t.engineersInScope)} engineers`,
    );
    await expect(kpi(page, 'Installed a skill')).toContainText(
      `${integer.format(t.engineersWithSkills)} of ${integer.format(t.engineersInScope)}`,
    );
    await expect(kpi(page, 'Active last 7 days')).toContainText(
      `${integer.format(t.engineersUsingLast7Days)} of ${integer.format(t.engineersInScope)}`,
    );

    // The table pages, so check the skills on its first page.
    let checked = 0;
    for (const skill of data.skills) {
      // A row is one skill in one tool, so the name alone can match several.
      const line = row(page, skill.name).filter({ hasText: HARNESS_LABEL[skill.harness] ?? '' });
      if ((await line.count()) === 0) continue;
      await expect(line).toContainText(
        `${integer.format(skill.activeEngineers)} of ${integer.format(skill.installedEngineers)}`,
      );
      await expect(line).toContainText(share(skill.activeEngineers, skill.installedEngineers));
      await expect(line).toContainText(integer.format(skill.invocations));
      checked += 1;
    }
    expect(checked).toBeGreaterThan(0);
  });

  test('org overview', async ({ page }) => {
    const data = await open(page, '/org', ORG, (body) => api.OrgOverview.parse(body));

    await expect(kpi(page, 'Active engineers')).toContainText(
      `${integer.format(data.activeEngineers)} of ${integer.format(data.engineers)}`,
    );
    const total = kpi(page, 'Estimated cost');
    await expect(total).toContainText(cost(data.cost.costUsd));
    // A cost always shows its coverage.
    await expect(total).toContainText(`${percent.format(data.cost.costCoverage)} of usage priced`);
    await expect(kpi(page, 'Sessions per engineer')).toContainText(
      data.sessionsPerEngineer.p50 === null
        ? NOT_MEASURED
        : integer.format(data.sessionsPerEngineer.p50),
    );
    await expect(kpi(page, 'Subagent share')).toContainText(
      data.subagentShare === null ? NOT_MEASURED : percent.format(data.subagentShare),
    );

    expect(data.harnesses.length).toBeGreaterThan(0);
    for (const harness of data.harnesses) {
      const line = row(page, HARNESS_LABEL[harness.harness] ?? harness.harness);
      await expect(
        line.getByRole('img', {
          name: `${integer.format(harness.activeEngineers)} of ${integer.format(data.engineers)} engineers`,
        }),
      ).toBeVisible();
      await expect(line).toContainText(integer.format(harness.sessions));
      await expect(line).toContainText(cost(harness.cost.costUsd));
      if (harness.tokens !== null) {
        await expect(line).toContainText(`${compact.format(harness.tokens)} tokens`);
      } else if (harness.credits !== null) {
        // Credits stay credits. They are never shown as tokens or dollars.
        await expect(line).toContainText(`${integer.format(harness.credits)} credits`);
      } else {
        await expect(line).toContainText(NOT_MEASURED);
      }
    }
    if (!ON_STACK) {
      // The mock org has tools with no token counts and no price. Neither may read as zero.
      expect(data.harnesses.some((h) => h.tokens === null && h.credits === null)).toBe(true);
      expect(data.harnesses.some((h) => h.cost.costUsd === null)).toBe(true);
      // And priced usage, so the breakdown below has lines to check.
      expect(data.cost.explain?.length).toBeGreaterThan(0);
    }
    await expect(page.getByText('$0', { exact: true })).toHaveCount(0);

    // The page asks for ?explain=true. Each price line is on screen; none when nothing is priced.
    const lines = data.cost.explain ?? [];
    const breakdown = page.locator('.fw-card').filter({ hasText: 'How the cost is priced' });
    await expect(breakdown).toHaveCount(lines.length === 0 ? 0 : 1);
    for (const line of lines) {
      const priced = breakdown.getByRole('row').filter({ hasText: line.price.key });
      await expect(priced.filter({ hasText: centsOf(line.costUsd) }).first()).toBeVisible();
    }

    for (const bucket of data.sessionsPerEngineer.buckets) {
      await expect(
        page.getByTitle(
          `${integer.format(bucket.engineers)} engineers had ${band(bucket.from, bucket.to)} sessions`,
        ),
      ).toBeVisible();
    }
  });

  test('org usage trend', async ({ page }) => {
    const data = await open(page, '/org', ORG_TREND, (body) => api.OrgTrend.parse(body));
    const last = data.days.at(-1);
    if (data.days.length < 2 || !last) {
      await expect(page.getByText('Not enough days')).toBeVisible();
      return;
    }
    // Each chart names its latest day's value for screen readers.
    await expect(
      page.getByRole('group', { name: /^Active engineers, daily from/ }),
    ).toHaveAccessibleName(
      new RegExp(`Latest ${integer.format(last.activeEngineers)} engineers\\.`),
    );
    await expect(page.getByRole('group', { name: /^Sessions, daily from/ })).toHaveAccessibleName(
      new RegExp(`Latest ${integer.format(last.sessions)} sessions\\.`),
    );
  });

  test('leader drill-down', async ({ page }) => {
    const data = await open(page, '/leaders', LEADER, (body) => api.LeaderRollup.parse(body));

    await expect(kpi(page, 'Active engineers')).toContainText(
      `${integer.format(data.total.activeEngineers)} of ${integer.format(data.total.engineers)}`,
    );
    await expect(kpi(page, 'Sessions')).toContainText(integer.format(data.total.sessions));
    const total = kpi(page, 'Estimated cost');
    await expect(total).toContainText(cost(data.total.cost.costUsd));
    await expect(total).toContainText(
      `${percent.format(data.total.cost.costCoverage)} of usage priced`,
    );

    const teams = page.locator('.fw-card').filter({ hasText: `Teams under ${data.manager.name}` });
    expect(data.teams.length).toBeGreaterThan(0);
    for (const team of firstPage(data.teams)) {
      const line = teams.getByRole('row').filter({ hasText: team.managerName });
      await expect(line).toContainText(
        `${integer.format(team.activeEngineers)} of ${integer.format(team.engineers)}`,
      );
      await expect(line).toContainText(integer.format(team.sessions));
      await expect(line).toContainText(cost(team.cost.costUsd));
      await expect(line).toContainText(`${percent.format(team.cost.costCoverage)} of usage priced`);
    }

    // People and teams are listed by name, never by a usage metric (spec 8).
    // The leader on both stacks has direct reports, so both cards show.
    expect(data.directReports.length).toBeGreaterThan(0);
    const cards = [`Teams under ${data.manager.name}`, `Reporting to ${data.manager.name}`];
    for (const title of cards) {
      const card = page.locator('.fw-card').filter({ hasText: title });
      const names = await card.locator('tbody tr td:first-child').allInnerTexts();
      const shown = names.map((name) => name.split('\n').at(-1)?.trim() ?? '');
      expect(shown.length).toBeGreaterThan(0);
      expect(shown).toEqual([...shown].sort((a, b) => a.localeCompare(b)));
    }
  });

  test('a direct report opens their engineer page', async ({ page }) => {
    const data = await open(page, '/leaders', LEADER, (body) => api.LeaderRollup.parse(body));
    const first = [...data.directReports].sort((a, b) => a.name.localeCompare(b.name))[0];
    if (!first) throw new Error('The leader has no direct reports to open.');
    const reports = page
      .locator('.fw-card')
      .filter({ hasText: `Reporting to ${data.manager.name}` });
    await reports.getByRole('row').filter({ hasText: first.name }).first().click();
    await expect(page).toHaveURL(new RegExp(`/engineers/${encodeURIComponent(first.engineerId)}`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(first.name);
  });

  test('leader drill-down adds the teams below at two levels', async ({ page }) => {
    const first = await open(page, '/leaders', LEADER, (body) => api.LeaderRollup.parse(body));
    const deeper = page.waitForResponse(
      (response) =>
        LEADER.test(new URL(response.url()).pathname) && response.url().includes('depth=2'),
    );
    await page.getByRole('tab', { name: '2 levels' }).click();
    const data = api.LeaderRollup.parse(await (await deeper).json());

    expect(data.teams.length).toBeGreaterThan(first.teams.length);
    const teams = page.locator('.fw-card').filter({ hasText: `Teams under ${data.manager.name}` });
    for (const team of firstPage(data.teams)) {
      await expect(teams.getByRole('row').filter({ hasText: team.managerName })).toContainText(
        integer.format(team.sessions),
      );
    }
  });

  test('practice health', async ({ page }) => {
    const answered = page.waitForResponse((response) =>
      PRACTICE.test(new URL(response.url()).pathname),
    );
    const data = await open(page, '/practice', PRACTICE, (body) =>
      api.PracticeHealth.parse(body),
    ).catch(() => null);
    if (data === null) {
      // The API has no rule catalog yet and says so with a typed 503. The page
      // says what is missing and shows no counts, so nothing reads as zero.
      const response = await answered;
      expect(response.status()).toBe(503);
      expect(api.Problem.parse(await response.json()).type).toBe(
        api.ProblemType.RuleCatalogMissing,
      );
      await expect(page.getByText('No practice rules yet')).toBeVisible();
      await expect(
        page.getByText('No practice rules are installed in app.practice_rule'),
      ).toBeVisible();
      await expect(kpi(page, 'Engineers with findings')).toHaveCount(0);
      return;
    }
    const { engineersWithFindings, engineersWithCritical, activeEngineers } = data.totals;
    if (
      engineersWithFindings === null ||
      engineersWithCritical === null ||
      activeEngineers === null
    ) {
      // No evaluated day in the range: the counts are unknown and none is shown.
      expect(data.dataThrough).toBeNull();
      await expect(page.getByText('No rules checked yet')).toBeVisible();
      await expect(kpi(page, 'Engineers with findings')).toHaveCount(0);
      return;
    }
    const t = { engineersWithFindings, engineersWithCritical, activeEngineers };

    const withFindings = kpi(page, 'Engineers with findings');
    await expect(withFindings).toContainText(share(t.engineersWithFindings, t.activeEngineers));
    await expect(withFindings).toContainText(
      `${integer.format(t.engineersWithFindings)} of ${integer.format(t.activeEngineers)} active engineers`,
    );
    await expect(kpi(page, 'With a critical finding')).toContainText(
      `${integer.format(t.engineersWithCritical)} of ${integer.format(t.activeEngineers)}`,
    );
    await expect(kpi(page, 'Rules with findings')).toContainText(
      `${integer.format(data.rules.filter((rule) => rule.engineers > 0).length)} of ${integer.format(data.rules.length)}`,
    );
    await expect(kpi(page, 'Findings')).toContainText(
      integer.format(data.rules.reduce((sum, rule) => sum + rule.findings, 0)),
    );

    let checked = 0;
    for (const rule of data.rules) {
      const line = row(page, rule.name);
      if ((await line.count()) === 0) continue;
      await expect(line).toContainText(
        `${integer.format(rule.engineers)} of ${integer.format(t.activeEngineers)}`,
      );
      await expect(line).toContainText(integer.format(rule.findings));
      checked += 1;
    }
    expect(checked).toBeGreaterThan(0);
  });
});

test.describe('a null never reads as zero', () => {
  test('skill adoption', async ({ page }) => {
    test.skip(ON_STACK, 'Needs skill rows, and the synthetic traffic installs no skills.');
    await rewrite(page, SKILLS, (body) => {
      const data = api.SkillAdoption.parse(body);
      data.totals.engineersInScope = 0;
      for (const skill of data.skills) skill.medianDaysToFirstUse = null;
      Object.assign(body, data);
    });
    await page.goto('/skills');
    await expect(kpi(page, 'Engineers using skills')).toContainText(NOT_MEASURED);
    await expect(page.getByRole('row').filter({ hasText: 'Not used yet' }).first()).toBeVisible();
  });

  test('org overview', async ({ page }) => {
    await rewrite(page, ORG, (body) => {
      const data = api.OrgOverview.parse(body);
      data.cost = { costUsd: null, costCoverage: 0 };
      data.sessionsPerEngineer.p50 = null;
      data.subagentShare = null;
      Object.assign(body, data);
    });
    await page.goto('/org');
    const total = kpi(page, 'Estimated cost');
    await expect(total).toContainText(NOT_PRICED);
    await expect(total).toContainText('0% of usage priced');
    await expect(kpi(page, 'Sessions per engineer')).toContainText(NOT_MEASURED);
    await expect(kpi(page, 'Subagent share')).toContainText(NOT_MEASURED);
  });

  test('leader drill-down', async ({ page }) => {
    await rewrite(page, LEADER, (body) => {
      const data = api.LeaderRollup.parse(body);
      data.total.cost = { costUsd: null, costCoverage: 0 };
      data.total.subagentShare = null;
      for (const team of data.teams) team.cost = { costUsd: null, costCoverage: 0 };
      Object.assign(body, data);
    });
    await page.goto('/leaders');
    await expect(kpi(page, 'Estimated cost')).toContainText(NOT_PRICED);
    await expect(kpi(page, 'Subagent share')).toContainText(NOT_MEASURED);
    await expect(page.getByRole('row').filter({ hasText: NOT_PRICED }).first()).toBeVisible();
    await expect(page.getByText('$0', { exact: true })).toHaveCount(0);
  });

  test('practice health', async ({ page }) => {
    test.skip(ON_STACK, 'The real route answers 503 until the rule catalog exists.');
    await rewrite(page, PRACTICE, (body) => {
      const data = api.PracticeHealth.parse(body);
      // Nobody ran a session, so a share of active engineers has no denominator.
      data.totals.activeEngineers = 0;
      data.totals.engineersWithFindings = 0;
      data.totals.engineersWithCritical = 0;
      Object.assign(body, data);
    });
    await page.goto('/practice');
    await expect(kpi(page, 'Engineers with findings')).toContainText(NOT_MEASURED);
    await expect(page.getByRole('row').filter({ hasText: NOT_MEASURED }).first()).toBeVisible();
  });
});

test('a 403 from the API shows its sentence, not a blank page', async ({ page }) => {
  const detail = 'You can only open engineers in your own reporting chain.';
  await page.route(
    (url) => /^\/api\/v1\/engineers\//.test(url.pathname),
    (route) =>
      route.fulfill({
        status: 403,
        contentType: api.PROBLEM_CONTENT_TYPE,
        json: api.problem(403, detail),
      }),
  );
  await page.goto('/engineers/e-111');
  await expect(page.getByText(detail)).toBeVisible();
});

test('practice health with no rule catalog says what is missing', async ({ page }) => {
  await page.route(
    (url) => PRACTICE.test(url.pathname),
    (route) =>
      route.fulfill({
        status: 503,
        contentType: api.PROBLEM_CONTENT_TYPE,
        json: api.typedProblem(
          api.ProblemType.RuleCatalogMissing,
          503,
          'No practice rules are installed, so nothing has been evaluated. Ask a platform admin to install the rule catalog.',
        ),
      }),
  );
  await page.goto('/practice');
  await expect(page.getByText('No practice rules yet')).toBeVisible();
  await expect(kpi(page, 'Findings')).toHaveCount(0);
});

test('the header names the person signed in, not their ID', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The note is hidden at phone width. The avatar stands in for it.');
  await page.route(
    (url) => url.pathname === '/api/session',
    async (route) => {
      const response = await route.fetch();
      const session = (await response.json()) as Record<string, unknown>;
      // Only API mode says who you are. Mock mode says "Sample data".
      await route.fulfill({
        response,
        json: { ...session, mode: 'api', engineerId: 'e-111', displayName: 'Casey Moreau' },
      });
    },
  );
  await page.goto('/me');
  await expect(page.getByText('Signed in as Casey Moreau')).toBeVisible();
  await expect(page.getByText('Signed in as e-111')).toHaveCount(0);
});

test('fleet health with no uploads in the period says so', async ({ page }) => {
  await rewrite(page, /^\/api\/v1\/fleet\/health$/, (body) => {
    body['uploads'] = [];
    body['rejections'] = [];
  });
  await page.goto('/admin/fleet');
  await expect(kpi(page, 'Records rejected')).toContainText('No records received');
  await expect(kpi(page, 'Records rejected')).not.toContainText(NOT_MEASURED);
  await expect(page.getByText('No records were rejected in this period.')).toBeVisible();
});

test('the skill status list names the tool, since a skill is listed once per tool', async ({
  page,
}) => {
  await page.goto('/skills');
  // Every status reason counts engineers. Navigation items do not.
  const item = page
    .locator('li')
    .filter({ hasText: /engineers? / })
    .first();
  await expect(item).toContainText(new RegExp(Object.values(HARNESS_LABEL).join('|')));
});

for (const path of ['/org', '/skills', '/practice']) {
  test(`no table text on ${path} is cut off`, async ({ page }) => {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('table').first()).toBeVisible();
    // Tables keep a 720px minimum and scroll sideways on a phone, so a column
    // sized too small truncates its text with an ellipsis instead of wrapping.
    const cut = await page.locator('table').evaluateAll((tables) =>
      tables.flatMap((table) =>
        [...table.querySelectorAll('th, td, th *, td *')]
          .filter((el) => el.children.length === 0 && el.textContent.trim() !== '')
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.textContent.trim()),
      ),
    );
    expect(cut).toEqual([]);
  });
}

/** How many lines each element's text takes, from the line boxes of its text. */
function linesOf(elements: Locator): Promise<number[]> {
  return elements.evaluateAll((els) =>
    els.map((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
    }),
  );
}

for (const path of ['/practice', '/leaders', '/me']) {
  test(`no item in a table cell list on ${path} breaks across lines`, async ({ page }) => {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    // A list of departments or tools may wrap between items, never inside one.
    const items = page.locator('td li');
    const lines = await linesOf(items);
    const texts = await items.allTextContents();
    expect(texts.filter((_, i) => (lines[i] ?? 0) > 1)).toEqual([]);
  });
}

// Every trend chart today plots a count, a 7-day average of one included.
for (const path of ['/org', '/skills', '/practice']) {
  test(`count charts on ${path} read as whole numbers`, async ({ page }) => {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    const charts = page.locator('[data-value="count"]');
    await expect(charts.first()).toBeVisible();
    const labels: string[] = [];
    for (const chart of await charts.all()) {
      const svg = chart.locator('svg').first();
      // The resting point label and the y axis.
      labels.push(...(await svg.locator('text').allTextContents()));
      // The tooltip, at both ends and the middle.
      const box = await svg.boundingBox();
      if (!box) throw new Error(`A count chart on ${path} has no box.`);
      for (const at of [0.1, 0.5, 0.98]) {
        await svg.hover({ position: { x: box.width * at, y: box.height / 2 } });
        labels.push(...(await chart.getByRole('status').allTextContents()));
      }
    }
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.filter((label) => /\d\.\d/.test(label))).toEqual([]);
  });
}

test('the breadcrumb shows each name whole', async ({ page }) => {
  test.skip(ON_STACK, 'e-111 is in the mock org only.');
  // Three names of a usual length do not fit one phone line, and each fits Dew's 200px crumb.
  const long = (name: unknown) => `${String(name)} Hartley`;
  await rewrite(page, /^\/api\/v1\/engineers\/[^/]+$/, (body) => {
    const engineer = body['engineer'] as { name: string };
    engineer.name = long(engineer.name);
    body['chain'] = (body['chain'] as { name: string }[]).map((p) => ({
      ...p,
      name: long(p.name),
    }));
  });
  await page.goto('/engineers/e-111');
  const crumbs = page.getByRole('navigation', { name: 'Where this page sits' });
  await expect(crumbs).toBeVisible();
  const cut = await crumbs
    .locator('a, span')
    .evaluateAll((els) =>
      els
        .filter((el) => el.children.length === 0 && el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.textContent.trim()),
    );
  expect(cut).toEqual([]);
});

test('practice health lists every department in full', async ({ page }) => {
  test.skip(ON_STACK, 'Rewrites the mock response.');
  const names = ['Platform engineering', 'Developer experience', 'Payments and billing'];
  await rewrite(page, PRACTICE, (body) => {
    for (const rule of body['rules'] as { departments: unknown[] }[]) {
      rule.departments = names.map((name, i) => ({
        orgUnitId: `org-${String(i)}`,
        name,
        engineers: 2,
      }));
    }
  });
  await page.goto('/practice');
  const items = row(page, 'Empty sessions').locator('td li');
  await expect(items).toHaveText(names.map((n) => `${n} 2`));
  expect(await linesOf(items)).toEqual(names.map(() => 1));
  const list = items.first().locator('xpath=..');
  const cut = await list.evaluate((el) => {
    // The cell's own box, and any box around it that clips.
    for (let e: Element | null = el; e && e.tagName !== 'TD'; e = e.parentElement) {
      if (e.scrollWidth > e.clientWidth + 1) return true;
    }
    return false;
  });
  expect(cut).toBe(false);
});

test('skill adoption compares only against a period that has data', async ({ page }) => {
  // The view also asks for the period before. When no day in it was rolled up,
  // the API answers zeros with dataThrough null: unknown, not zero adoption.
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  await page.route(
    (url) => SKILLS.test(url.pathname) && (url.searchParams.get('to') ?? '') < twoDaysAgo,
    async (route) => {
      const response = await route.fetch();
      const data = api.SkillAdoption.parse(await response.json());
      data.dataThrough = null;
      data.totals = {
        ...data.totals,
        engineersWithSkills: 0,
        engineersUsingSkills: 0,
        engineersUsingLast7Days: 0,
        trend: [],
      };
      data.skills = [];
      await route.fulfill({ response, json: data });
    },
  );
  await page.goto('/skills');
  await page.waitForLoadState('networkidle');
  const using = kpi(page, 'Engineers using skills');
  await expect(using).toBeVisible();
  await expect(using).not.toContainText('pts');
});

/** How many lines the first child of each element takes: the value, not the "of" after it. */
function valueLines(elements: Locator): Promise<{ text: string; lines: number }[]> {
  return elements.evaluateAll((els) =>
    els.map((el) => {
      const range = document.createRange();
      if (el.firstChild) range.selectNode(el.firstChild);
      const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
      return { text: el.firstChild?.textContent ?? '', lines };
    }),
  );
}

for (const [path, apiPath] of [
  ['/org', ORG],
  ['/leaders', LEADER],
] as const) {
  test(`no KPI value on ${path} breaks across lines, "Not measured" included`, async ({ page }) => {
    await rewrite(page, apiPath, (body) => {
      const totals = (path === '/org' ? body : body['total']) as Record<string, unknown>;
      totals['cost'] = { costUsd: null, costCoverage: 0 };
      totals['subagentShare'] = null;
    });
    await page.goto(path);
    await expect(kpi(page, 'Subagent share')).toContainText(NOT_MEASURED);
    const values = await valueLines(page.locator('[data-kpi-value]'));
    expect(values.length).toBeGreaterThan(0);
    expect(values.filter((v) => v.lines > 1)).toEqual([]);
  });
}

/** Cards whose content reaches past their bottom edge, so it is cut off or drawn over the next card. */
function spilled(page: Page): Promise<string[]> {
  return page.locator('.fw-card').evaluateAll((cards) =>
    cards.flatMap((card) => {
      const bottom = card.getBoundingClientRect().bottom;
      const over = [...card.querySelectorAll('*')].some((el) => {
        const box = el.getBoundingClientRect();
        return box.height > 0 && box.bottom > bottom + 1;
      });
      return over ? [card.getAttribute('aria-label') ?? card.textContent.slice(0, 40)] : [];
    }),
  );
}

for (const path of ['/skills', '/leaders', '/org', '/practice', '/me', '/admin/fleet']) {
  test(`no card on ${path} spills its content`, async ({ page }) => {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.fw-card').first()).toBeVisible();
    expect(await spilled(page)).toEqual([]);
  });
}

test('a fleet on many collector versions stays inside its card', async ({ page }) => {
  await rewrite(page, /^\/api\/v1\/fleet\/health$/, (body) => {
    body['agentVersions'] = Array.from({ length: 12 }, (_, i) => ({
      version: `0.${String(12 - i)}.0`,
      devices: 1,
    }));
  });
  await page.goto('/admin/fleet');
  await expect(page.getByRole('region', { name: 'Collector versions' })).toContainText('0.12.0');
  expect(await spilled(page)).toEqual([]);
});

test('fleet health with no devices says so in every card', async ({ page }) => {
  await rewrite(page, /^\/api\/v1\/fleet\/health$/, (body) => {
    body['devices'] = { total: 0, reportingLastDay: 0, quiet: 0, silent: 0, unassigned: 0 };
    body['agentVersions'] = [];
    body['uploads'] = [];
    body['rejections'] = [];
    body['harnesses'] = [];
    body['quietDevices'] = [];
    body['silentDevices'] = [];
  });
  await page.goto('/admin/fleet');
  await expect(kpi(page, 'Records rejected')).toContainText('No records received');
  // No card is blank, and none says more days or an all-clear would help.
  for (const section of await page.locator('section.fw-card').all()) {
    const title = (await section.getAttribute('aria-label')) ?? '';
    const text = (await section.innerText()).replace(title, '').trim();
    expect(text, `${title} is blank`).not.toBe('');
  }
  await expect(page.getByText('Pick a longer period')).toHaveCount(0);
  await expect(page.getByText('Every device is reporting')).toHaveCount(0);
});

test('my data shows an API error once', async ({ page }) => {
  const detail = 'You are not in the directory, so there is nothing to show.';
  await page.route(
    (url) => url.pathname === '/api/v1/me/data',
    (route) =>
      route.fulfill({
        status: 404,
        contentType: api.PROBLEM_CONTENT_TYPE,
        json: api.problem(404, detail),
      }),
  );
  await page.goto('/me');
  await expect(page.getByText(detail).first()).toBeVisible();
  await expect(page.getByText(detail)).toHaveCount(1);
});
