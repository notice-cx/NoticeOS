import type { Page } from '@playwright/test';
import { test, expect } from '../journey-test';
import { JOURNEY_ASSET, JOURNEY_FINDING_KEY, PR_SMOKE } from '../fixtures';

const SECOND = 'second.example';

interface FiledTask { id: string; title: string; description: string; labels: string[]; metadata: Record<string, unknown> | null }
async function tasks(page: Page): Promise<FiledTask[]> {
  return ((await (await page.request.get('/__journey/status')).json()) as { tasks: FiledTask[] }).tasks;
}

async function assertNoPageOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
}

test('a person adds work from the portfolio and from a product, and each time returns to the page they were on', { tag: PR_SMOKE }, async ({ page, baseURL, isMobile }, info) => {
  const failures: string[] = [];
  page.on('pageerror', error => failures.push(error.message));
  expect((await page.request.post('/__journey/reset')).ok()).toBe(true);
  for (const [id, displayName] of [[JOURNEY_ASSET, 'Journey Example'], [SECOND, 'Second Example']]) {
    expect((await page.request.post('/api/assets', { headers: { origin: baseURL! }, data: { id, domain: id, displayName } })).status()).toBe(201);
  }
  for (const setup of ['ntasks', 'task-source', 'finding']) expect((await page.request.post(`/__journey/${setup}`)).ok()).toBe(true);
  const shot = async (name: string) => {
    for (const colorScheme of ['dark', 'light'] as const) {
      await page.evaluate(light => document.documentElement.classList.toggle('light', light), colorScheme === 'light');
      await page.screenshot({ path: info.outputPath(`${name}-${colorScheme}.png`), animations: 'disabled' });
    }
    await page.evaluate(() => document.documentElement.classList.remove('light'));
  };
  const before = (await tasks(page)).length;

  // From the portfolio, naming both products: the person has to say which.
  await page.goto('/assets');
  await expect(page.locator('#boot-splash')).toHaveCount(0);
  const add = page.getByRole('button', { name: 'Add work', exact: true });
  await expect(add).toHaveCount(1);
  await assertNoPageOverflow(page);
  await shot('portfolio');
  const size = (await add.boundingBox())!;
  if (isMobile) { expect(size.height).toBeGreaterThanOrEqual(44); await add.tap(); }
  else { await add.focus(); await page.keyboard.press('Enter'); }
  const dialog = page.getByRole('dialog', { name: 'Add work' });
  const words = dialog.getByRole('textbox');
  await expect(words).toBeFocused();
  await words.fill('Sitemap URLs fell on Journey Example and maybe on Second Example');
  await shot('write');
  await page.keyboard.press('Control+Enter');
  const choice = dialog.getByRole('group', { name: 'Which product is this about?' });
  await expect(choice.getByRole('radio')).toHaveCount(2);
  await expect(choice.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'File investigation' })).toHaveCount(0);
  await choice.getByText('Second Example', { exact: true }).click();
  await expect(dialog.locator('[data-add-work-blocked]')).toContainText('Second Example has no task project yet.');
  await shot('blocked');
  await choice.getByText('Journey Example', { exact: true }).click();
  await expect(dialog.locator(`[data-add-work-evidence="finding:${JOURNEY_FINDING_KEY}"]`).getByRole('checkbox')).toBeChecked();
  await assertNoPageOverflow(page);
  await shot('review');
  const file = dialog.getByRole('button', { name: 'File investigation' });
  await expect(file).toBeInViewport();
  await file.dblclick();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/\/assets$/);
  await expect(add).toBeFocused();
  const filed = (await tasks(page)).slice(before);
  expect(filed).toHaveLength(1);
  expect(filed[0]).toMatchObject({ title: 'Investigate: Sitemap URLs fell on Journey Example and maybe on Second…', labels: [], metadata: null });
  expect(filed[0]!.description).toContain('It gives no permission to change, publish or release anything');
  expect(filed[0]!.description).toContain('- Finding: Sitemap URLs fell from 120 to 80 (Sitemap URLs: -40, Aug 30–Sep 5, 2026)');
  const outcome = page.locator('[data-sonner-toast]').filter({ hasText: `Filed ${filed[0]!.id}` });
  await expect(outcome.getByRole('button', { name: 'Open task' })).toBeVisible();
  await shot('filed');

  // From the product, the open task is offered first, and using it files nothing.
  await page.goto(`/assets/${JOURNEY_ASSET}/growth?range=7`);
  await expect(page.locator('#boot-splash')).toHaveCount(0);
  await add.click();
  await words.fill('Our sitemap URLs fell again');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog.getByRole('radio', { name: /Journey Example.*You are on its page/ })).toBeChecked();
  const existing = dialog.locator(`[data-add-work-task="${filed[0]!.id}"]`);
  await expect(existing).toContainText('Shares');
  await assertNoPageOverflow(page);
  await shot('existing');
  await existing.getByRole('button', { name: /^Use this task/ }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/assets/${JOURNEY_ASSET.replace('.', '\\.')}/growth\\?range=7$`));
  expect(await tasks(page)).toHaveLength(before + 1);
  await page.locator('[data-sonner-toast]').filter({ hasText: `Using ${filed[0]!.id}` }).getByRole('button', { name: 'Open task' }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${filed[0]!.id}`));
  expect(failures).toEqual([]);
});
