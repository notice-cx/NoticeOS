import { test, expect } from '../journey-test';
import { JOURNEY_ASSET, JOURNEY_NOW } from '../fixtures';
import { fetchToRewrite } from '../rewritten-read.mjs';
import type { AssetDetailPayload } from '@shared/asset-detail';
import type { NewTask } from '@/lib/api';

const query = 'Meal plan, weekly';

test.beforeEach(async ({ request }) => {
  const reset = await request.post('/__journey/reset');
  expect(reset.ok()).toBe(true);
  expect((await (await request.get('/__journey/status')).json()).isolated).toBe(true);
});

async function noOverflow(page: import('@playwright/test').Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
}

test('workflow handoff copies supported task instructions and files the same evidence', async ({ page, context, request, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  expect((await request.post('/api/assets', { headers: { origin: baseURL! },
    data: { id: JOURNEY_ASSET, domain: JOURNEY_ASSET, displayName: 'Journey Example' } })).status()).toBe(201);
  expect((await request.post('/__journey/ntasks')).ok()).toBe(true);
  await page.route(`**/api/assets/${JOURNEY_ASSET}?*`, async route => {
    const { response, headers } = await fetchToRewrite(route);
    const payload = await response.json() as AssetDetailPayload;
    payload.executive = { schemaVersion: 1, asset: JOURNEY_ASSET, generatedAt: JOURNEY_NOW,
      windowStart: '2026-08-30', windowEnd: '2026-09-05', sourceArchiveCount: 1, methodology: [], suppressedItems: [], items: [], searchPages: null, productUse: null, searchIntelligence: null, serpPanel: null,
      searchQueries: { google: { provider: 'google', currentStart: '2026-08-30', currentEnd: '2026-09-05',
        previousStart: '2026-08-23', previousEnd: '2026-08-29', daysPerWindow: 7,
        movers: [{ query, currentImpressions: 200, previousImpressions: 2000, impressionDelta: -1800,
          impressionDeltaPercent: -90, currentPosition: 12, previousPosition: 3, positionImprovement: -9 }],
        evidence: [], source: 'gsc/search-analytics', caveat: 'Synthetic completed reporting windows.' }, bing: null, dataforseo: null } };
    await route.fulfill({ response, headers, json: payload });
  });
  await page.route('**/api/tasks/capabilities', route => route.fulfill({ json: {
    live: true, writable: true, projectSelection: true, operations: ['create', 'update', 'comment', 'close'], reason: null,
  } }));
  const project = { projectId: '33333333-1111-4111-8111-111111111111', logicalKey: 'journey-web', displayName: 'Journey Example', prefix: 'jt' };
  await page.route('**/api/tasks/projects', route => route.fulfill({ json: { projects: [project] } }));
  await page.route('**/api/tasks/service', async route => {
    const { response, headers } = await fetchToRewrite(route);
    await route.fulfill({ response, headers, json: { ...await response.json(),
      projects: [{ asset: JOURNEY_ASSET, prefix: project.prefix, project }] } });
  });
  const filed: NewTask[] = [];
  await page.route('**/api/tasks', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    filed.push(route.request().postDataJSON() as NewTask);
    await route.fulfill({ status: 201, json: { id: 'jt-handoff', project: project.logicalKey } });
  });
  await page.goto(`/assets/${JOURNEY_ASSET}/search`);
  await page.locator('#query-visibility summary').filter({ hasText: query }).click();
  await page.getByRole('button', { name: `Copy Markdown for ${query}`, exact: true }).click();
  await expect(page.getByRole('button', { name: `Copied for ${query}`, exact: true })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  for (const name of ['list_workspaces', 'get_task_guide', 'list_projects', 'create_task', 'claim_task', 'close_task']) expect(copied).toContain('`' + name + '`');
  expect(copied).not.toMatch(/bd (?:create|close)|config\/beads\.json/);
  const task = JSON.parse(copied.match(/`{3,}json\n([\s\S]*?)\n`{3,}/)![1]!) as Omit<NewTask, 'project'>;
  expect(task.metadata?.noticeos_key).toBe('meal plan, weekly');
  expect(task.description).toContain(`${baseURL}/assets/${JOURNEY_ASSET}`);
  await noOverflow(page);
  await page.getByRole('button', { name: `File task for ${query}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'File a task' });
  await expect(dialog.getByLabel('Title', { exact: true })).toHaveValue(task.title);
  await expect(dialog.getByLabel('Project', { exact: true })).toHaveValue(project.logicalKey);
  await expect(dialog.getByLabel('Description', { exact: true })).toHaveValue(task.description!);
  await noOverflow(page);
  await dialog.getByRole('button', { name: 'File task', exact: true }).click();
  await expect.poll(() => filed.length).toBe(1);
  expect(filed[0]).toEqual({ ...task, project: project.logicalKey });
});
