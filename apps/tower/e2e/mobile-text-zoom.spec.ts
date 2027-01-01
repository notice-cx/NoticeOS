import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from './journey-test';
import { sectionFrames } from './desk-layout';
import { JOURNEY_ASSET, LAYOUT_REVIEW } from './fixtures';
import { mockHostedOwner } from './hosted-owner';
import type { AttentionItem } from '../shared/wall';
import { WALL_FIXTURE_NOW, wallFixturePayload } from './wall-fixture';
import { buildWorkflowHistory } from '../vite/workflow-history';

// Measure overflow after layout so a label that fits on one line still passes.
function clippedLabels(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLElement>('*')].filter(el => {
    if (!el.clientWidth || !el.clientHeight) return false;
    const css = getComputedStyle(el);
    if (css.visibility === 'hidden') return false;
    return (css.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1)
      || (css.webkitLineClamp !== 'none' && css.webkitLineClamp !== '' && el.scrollHeight > el.clientHeight + 1);
  }).map(el => el.textContent?.trim());
}

// Canonical screens in App.tsx. The older properties and work addresses
// redirect to Portfolio and Tasks. The TV has no desk header.
const product = `/assets/${JOURNEY_ASSET}`;
const botDetector = `${product}/bot-detector`;
const routes = [
  '/', '/assets', '/assets/new', '/alerts', '/alerts/history', '/tasks', '/tasks/signed-in', '/agents',
  '/financials', '/workflows', '/workflows/schedule', '/workflows/notifications',
  '/health', '/health/operations', '/health/operations/schedule', '/health/operations/freshness',
  '/integrations', '/wall',
  '/settings', ...['ai', 'alert-rules', 'notifications', 'data-collection', 'tv-dashboard', 'ownership',
    'task-projects', 'installation'].map(tab => `/settings/${tab}`),
  product, ...['growth', 'journeys', 'financials', 'search', 'health', 'alerts', 'tasks',
    'activity', 'bot-detector', 'sources', 'settings'].map(tab => `${product}/${tab}`),
  '/profile', '/settings/members', '/settings/agents',
];

test('long names in navigation and Wall tiles fit at double phone text', async ({ page, request }) => {
  await checkTextZoom(page, request, ['/', '/wall']);
});

test('product names and labels fit every screen at portrait and phone widths and double phone text', { tag: LAYOUT_REVIEW }, async ({ page, request }) => {
  test.setTimeout(180_000);
  await checkTextZoom(page, request, routes);
});

async function checkTextZoom(page: Page, request: APIRequestContext, paths: string[]) {
  expect((await request.post('/__journey/reset')).ok()).toBe(true);
  expect((await (await request.get('/__journey/status')).json()).isolated).toBe(true);
  const displayName = 'Journey Example for Mountain Guides and Trail Maps';
  expect((await request.post('/api/assets', { data: { id: JOURNEY_ASSET, domain: JOURNEY_ASSET, displayName } })).ok()).toBe(true);
  for (const path of ['/__journey/wall-feed', '/__journey/task-source']) expect((await request.post(path)).ok()).toBe(true);
  await page.route('**/api/workflows*', route => route.fulfill({ json: {
    overrides: null, runtime: null, runtimeFresh: false, observationsFresh: false, historyAvailable: true,
    generatedAt: new Date().toISOString(), ...buildWorkflowHistory([], [], [], Date.now()),
  } }));
  await page.route('/api/installation', route => route.fulfill({ json: {
    folder: null, tower: null, postgresPort: null, launcher: null, commit: null, live: true, published: null,
  } }));

  for (const path of paths) {
    // Keep standalone Installation coverage before switching to the two
    // screens that only exist for a signed-in workspace owner.
    if (path === '/profile') await mockHostedOwner(page);
    if (path === botDetector) expect((await request.post('/__journey/bot-visits')).ok()).toBe(true);
    await page.setViewportSize({ width: 820, height: 1070 });
    await page.goto(path);
    const title = page.locator(path === '/wall' ? '[data-wall-screen] h2' : 'main h1').first();
    await expect(title, path).toBeVisible();
    await expect(page.locator('#boot-splash, [data-route-loading]')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: /^Loading/ })).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe(path);
    if (path === '/') await expect(page.getByText(displayName, { exact: true }).first()).toBeVisible();
    if (path === '/assets/new') await expect(page.getByRole('dialog')).toBeVisible();
    if (path === '/profile') await expect(page.getByText('sam@example.test')).toBeVisible();
    // Without a report the page has one sentence, which fits everywhere.
    if (path === botDetector) {
      await expect(page.locator('[data-bot-section="Visits a day"] [data-hero-chart]')).toBeVisible();
      for (const section of ['Likely bots', 'Odd, but unclear', 'Unusual, but people']) {
        await expect(page.locator(`[data-bot-section="${section}"] [data-bot-row]`).first()).toBeVisible();
      }
    }
    let phoneFont = 0;
    for (const [width, scale] of [[820, 1], [390, 1], [390, 2]] as const) {
      if (width === 390 && scale === 1) await page.setViewportSize({ width, height: 844 });
      if (scale === 2) await page.addStyleTag({ content: '* { -webkit-text-size-adjust: 200% !important; text-size-adjust: 200% !important; }' });
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      const size = await title.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      if (width === 390 && scale === 1) phoneFont = size;
      if (scale === 2) expect(size / phoneFont, path).toBeCloseTo(2, 1);
      const label = `${path} at ${width}px, ${scale * 100}% text`;
      expect.soft(await page.locator('body').evaluate(clippedLabels), label).toEqual([]);
      if (path !== '/wall') expect.soft(await page.locator('main').first().evaluate(sectionFrames), `Unexpected section frame at ${label}`).toEqual([]);
      expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), label).toBe(0);
      expect.soft(await page.locator('[data-read-failed], [data-route-load-failure]').count(), label).toBe(0);
      if (path === '/wall') {
        const cutTiles = await page.locator('[data-wall-screen] .wall-metric').evaluateAll(tiles =>
          tiles.filter(tile => tile.scrollHeight > tile.clientHeight + 1).map(tile => tile.textContent));
        expect.soft(cutTiles, label).toEqual([]);
      }
      if (path === botDetector && width === 390) {
        // What to do comes right under whether the bot still comes, before what explains it.
        const order = ['[data-bot-coming]', '[data-bot-fix-this]', '#bot-fix-says', '[data-bot-gaps]'];
        const boxes = await Promise.all(order.map(async part => (await page.locator(part).boundingBox())!));
        expect.soft(boxes.slice(1).every((box, index) => box.y >= boxes[index]!.y + boxes[index]!.height), label).toBe(true);
        expect.soft(boxes[1]!.width, label).toBe((await page.locator('[data-bot-detector]').boundingBox())!.width);
      }
      if (path === '/' && width === 390) {
        await page.getByRole('button', { name: 'Open navigation' }).click();
        const drawer = page.getByRole('dialog', { name: 'Navigation' });
        await expect(drawer).toBeVisible();
        const expand = drawer.getByRole('button', { name: /^Expand the .* list$/ });
        if (await expand.isVisible()) await expand.click();
        await expect(drawer.getByText(displayName, { exact: true })).toBeVisible();
        expect.soft(await drawer.evaluate(clippedLabels), label).toEqual([]);
        const cutInitials = await drawer.locator('[data-property-favicon]').evaluateAll(tiles =>
          tiles.filter(tile => tile.scrollHeight > tile.clientHeight + 1).map(tile => tile.getAttribute('data-property-favicon')));
        expect.soft(cutInitials, label).toEqual([]);
        await page.keyboard.press('Escape');
        await expect(drawer).toBeHidden();
      }
    }
  }
}

/** Pairs of the timeline's printed words that lie over each other. */
function coveredWords(root: HTMLElement) {
  const words = [...root.querySelectorAll<HTMLElement>('[data-event-timeline] *')].flatMap(el => {
    const text = [...el.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim();
    if (!text || el.closest('.sr-only') || getComputedStyle(el).visibility === 'hidden') return [];
    const range = document.createRange();
    range.selectNodeContents(el);
    const { top, bottom, left, right } = range.getBoundingClientRect();
    // A label that does not fit its bar drops out of its one-line box.
    const fit = el.closest('[data-fit-label]')?.getBoundingClientRect();
    return fit && top >= fit.bottom - 1 ? [] : [{ el, text, top, bottom, left, right }];
  });
  return words.flatMap((a, index) => words.slice(index + 1).filter(b => !a.el.contains(b.el) && !b.el.contains(a.el)
    && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1,
  ).map(b => `${a.text} / ${b.text}`));
}

test('no alert timeline label covers another at double phone text', async ({ page, request }, testInfo) => {
  expect((await request.post('/__journey/reset')).ok()).toBe(true);
  await page.clock.setFixedTime(new Date(WALL_FIXTURE_NOW));
  const wall = wallFixturePayload('one');
  const asset = wall.assets[0]!;
  // Short bars whose names fit beside them, above them or only inside them.
  wall.attention = ([[5, 'Home page did not load'], [21, 'Newsletter sent no mail'], [21, 'Pages lost'], [40, 'Sitemap shrank'], [100, 'Speed fell'], [400, 'No data']] as const)
    .map(([hours, message], index): AttentionItem => {
      const firedAt = new Date(Date.parse(WALL_FIXTURE_NOW) - hours * 3_600_000).toISOString();
      return { id: 700 + index, asset: asset.id, assetDisplayName: asset.displayName, severity: index % 2 ? 'warn' : 'error', kind: 'anomaly', message,
        firedAt, firstFiredAt: firedAt, metric: null, ruleId: 'synthetic-condition', ruleInputs: null, occurrences: 1, correlatedChanges: [] };
    });
  wall.snoozed = [];
  await page.route('**/api/wall', route => route.fulfill({ json: wall }));
  // The phone's own setting: larger from the first draw.
  await page.addInitScript(() => new MutationObserver((_changes, observer) => {
    if (!document.head) return;
    observer.disconnect();
    document.head.append(Object.assign(document.createElement('style'),
      { textContent: '* { -webkit-text-size-adjust: 200% !important; text-size-adjust: 200% !important; }' }));
  }).observe(document, { childList: true, subtree: true }));
  await page.goto('/alerts');
  const week = page.locator('[data-alert-week]');
  await expect(week.locator('[data-span]')).toHaveCount(6);
  await page.evaluate(() => document.fonts.ready);
  expect(await week.locator('[data-tick]').first().evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBe(22);
  await expect.poll(() => week.evaluate(coveredWords)).toEqual([]);
  await testInfo.attach('alert timeline', { body: await week.screenshot(), contentType: 'image/png' });
});

// Text-only resizing: the viewport stays 390px and actual rendered fonts must
// double. A device-pixel-ratio change would not exercise this layout contract.
for (const state of ['empty', 'loading', 'error', 'populated'] as const) {
  {
    const theme = 'dark' as const;
    test(`phone text resizing: ${state}, ${theme}`, async ({ page, request, baseURL }, testInfo) => {
      test.setTimeout(90_000);
      expect((await request.post('/__journey/reset')).ok()).toBe(true);
      expect((await (await request.get('/__journey/status')).json()).isolated).toBe(true);
      if (state === 'populated') {
        expect((await request.post('/api/assets', { data: {
          id: JOURNEY_ASSET, domain: JOURNEY_ASSET, displayName: 'Journey Example',
        } })).ok()).toBe(true);
        for (const route of ['/__journey/wall-feed', '/__journey/task-source']) {
          expect((await request.post(route)).ok()).toBe(true);
        }
      }
      await page.addInitScript(value => localStorage.setItem('noticeos:theme', value), theme);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      let release: (() => void) | undefined;
      const pending = new Promise<void>(resolve => { release = resolve; });
      if (state === 'loading' || state === 'error') {
        await page.route(url => url.origin === baseURL
          && ['/api/wall', '/api/work', '/api/tasks/projects'].includes(url.pathname), async route => {
          if (state === 'loading') { await pending; await route.abort(); }
          else await route.fulfill({ status: 503, json: { error: 'fixture_unavailable' } });
        });
      }
      const rows: object[] = [];
      try {
        for (const [route, name] of [['/', 'home'], ['/assets', 'sites'], ['/alerts', 'alerts']] as const) {
          await page.goto(route);
          const main = page.getByRole('main');
          const heading = main.getByRole('heading', { level: 1 });
          await expect(heading).toBeVisible();
          // Loading is the page's skeleton: a status whose words are for screen readers.
          const answer = state === 'loading' ? main.getByRole('status').filter({ hasText: 'Loading…' }).first()
            : state === 'error' ? main.locator('[data-read-failed]')
            : state === 'empty' ? main.locator({ home: '[data-first-run]', sites: '[data-assets-empty]',
              alerts: '[data-surface-hero]', tasks: '[data-task-hub-unavailable]' }[name])
            : main.locator({ home: '[data-home-brief]', sites: '[data-sites-answer], [data-portfolio-row]',
              alerts: '[data-surface-hero]', tasks: '[data-tasks-answer], [data-inbox-row], [data-task-row]' }[name]).first();
          await expect(answer).toBeVisible();
          const baselineFont = await heading.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
          for (const scale of [1, 2]) {
            await page.addStyleTag({ content: `* { -webkit-text-size-adjust:${scale * 100}% !important; text-size-adjust:${scale * 100}% !important; }` });
            await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            await page.evaluate(() => scrollTo(0, 0));
            const actualFont = await heading.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
            expect(actualFont / baselineFont).toBeCloseTo(scale, 1);
            if (state === 'populated' && name === 'home') {
              const brand = page.locator('.brand-lockup--compact');
              const ratio = await brand.evaluate(el => {
                const mark = el.querySelector('.notice-wordmark-mark')!.getBoundingClientRect();
                const letters = getComputedStyle(el.querySelector('.brand-wordmark')!);
                return mark.height / parseFloat(letters.fontSize);
              });
              expect(ratio, 'The Notice mark scales with the letters').toBeCloseTo(0.8, 2);
            }
            const box = await answer.boundingBox();
            expect(box).not.toBeNull();
            const measurements = await main.evaluate(scope => {
              const visible = (el: Element) => {
                const box = el.getBoundingClientRect(), css = getComputedStyle(el);
                return box.width > 0 && box.height > 0 && css.visibility !== 'hidden' && css.display !== 'none';
              };
              const incorrectMarks = [...scope.querySelectorAll('[data-row-affordance]')].filter(visible).filter(el =>
                el.getAttribute('data-row-affordance') === 'open' ? !el.closest('a[href]') : !el.closest('button[aria-expanded]'));
              return { overflowX: document.documentElement.scrollWidth - innerWidth,
                incorrectMarks: incorrectMarks.length, width: innerWidth, height: innerHeight };
            });
            const clipped = await main.evaluate(clippedLabels);
            rows.push({ state, theme, name, scale, baselineFont, actualFont, answerY: box!.y, clipped, ...measurements });
            await testInfo.attach(`${name}-${scale * 100}`, { body: await page.screenshot(), contentType: 'image/png' });
            expect(box!.y, `${name} answer starts in the top half`).toBeLessThan(422);
            expect({ ...measurements, clipped }).toMatchObject({ width: 390, height: 844, overflowX: 0, clipped: [], incorrectMarks: 0 });
          }
          if (state === 'populated' && name === 'home') {
            // Home's Problems link remains keyboard-reachable at double text
            // and scrolls into view when it receives focus.
            const action = main.getByRole('link', { name: 'All alerts →' });
            await expect(action).toBeVisible();
            for (let n = 0; n < 80 && !await action.evaluate(el => el === document.activeElement); n += 1) {
              await page.keyboard.press('Tab');
            }
            await expect(action).toBeFocused();
            await expect(action).toBeInViewport();
          }
          if (state === 'populated' && name === 'sites') {
            // The answer names the sites that need attention, each a way in.
            const row = main.locator('[data-portfolio-row]').first();
            const named = answer.locator('a[data-sites-answer-site]').first();
            await (await named.count() ? named : row.getByRole('link').first()).click();
            await expect(page).toHaveURL(/\/assets\/[^/]+/);
          }
        }
        expect(errors).toEqual([]);
      } finally {
        release?.();
        await page.unrouteAll({ behavior: 'wait' });
        await testInfo.attach('measurements', { body: JSON.stringify(rows, null, 2), contentType: 'application/json' });
      }
    });
  }
}
