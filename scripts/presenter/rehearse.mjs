// Browser proof for the local event workspace. Never accepts a remote URL.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JOURNEY_BROWSERS } from '../../apps/tower/e2e/journey-browsers.mjs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

// Seed and compare both unrelated fixtures on the disposable server used
// by --check. No connection string or database can be supplied by a caller.
export async function checkWorkspace(link, cluster, app) {
  cluster.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position)
    SELECT workspace_id,CASE WHEN n=1 THEN 'example.com' ELSE 'product-'||n||'.example.com' END,
      slug||' product '||n,'live',n FROM noticeos.workspaces CROSS JOIN generate_series(1,16) n
    WHERE slug IN ('east','west');`);
  const rows = () => cluster.sql(`SELECT w.slug,w.workspace_id,
    (SELECT md5(jsonb_agg(a ORDER BY asset_id)::text) FROM noticeos.assets a WHERE a.workspace_id=w.workspace_id) AS assets,
    (SELECT md5(jsonb_agg(c ORDER BY document_key)::text) FROM noticeos.config_documents c WHERE c.workspace_id=w.workspace_id) AS config
    FROM noticeos.workspaces w WHERE w.slug IN ('east','west') ORDER BY w.slug`);
  let prior;
  try { await rehearse(link, cluster, app, () => { prior = rows(); }); }
  catch (error) {
    console.error(String(error.stack).replace(/#key=[a-f0-9]+/gu, ''));
    throw new Error('Browser rehearsal failed.');
  }
  assert.equal(prior.length, 2);
  assert.deepEqual(rows(), prior);
  console.log('Both customer workspaces retained their products and configuration.');
}

async function customerLinks(context, origin, cluster, { workspaces, outbox }) {
  const [east] = workspaces;
  assert.equal(new URL(east.url).origin, origin);
  async function signIn(page, path, label) {
    const prior = new Set(readdirSync(outbox));
    await page.goto(path);
    await page.getByLabel('Email *', { exact: true }).fill(east.email);
    await page.getByRole('button', { name: 'Send code', exact: true }).click();
    const input = page.getByLabel('Email code *', { exact: true });
    await input.waitFor();
    const codes = readdirSync(outbox).filter(f => !prior.has(f)).flatMap(f => {
      const mail = JSON.parse(readFileSync(join(outbox, f), 'utf8'));
      const code = mail.to === east.email && /\b([0-9]{6})\.$/u.exec(mail.text);
      return code ? [code[1]] : [];
    });
    assert.equal(codes.length, 1);
    await input.fill(codes[0]);
    await page.getByRole('button', { name: label, exact: true }).click();
  }
  const chooser = page => page.getByRole('heading', { name: 'Choose a workspace' }).waitFor();
  const account = page => page.getByRole('button', { name: 'Account menu' });
  async function opened(page, name) {
    await account(page).waitFor();
    assert.equal(await account(page).getAttribute('title'), name + ' workspace');
  }
  const first = await context.newPage();
  await signIn(first, east.url, 'Sign in and join');
  await first.waitForURL(origin + '/east');
  await opened(first, 'East');
  await first.goto(origin + '/west/settings');
  await chooser(first);
  await first.getByRole('button', { name: 'Sign out' }).click();
  await first.getByLabel('Email *', { exact: true }).waitFor();
  cluster.run(`INSERT INTO noticeos_identity.auth_member (id, organization_id, user_id, role, created_at)
    SELECT gen_random_uuid(), w.workspace_id, u.id, 'viewer', now()
    FROM noticeos.workspaces w CROSS JOIN noticeos_identity.auth_user u
    WHERE w.slug='west' AND u.email=:'email'`, { vars: { email: east.email } });
  const saved = origin + '/east/assets/example.com';
  await signIn(first, saved, 'Sign in');
  await opened(first, 'East');
  assert.equal(first.url(), saved);
  const second = await context.newPage();
  await second.goto(origin + '/west/settings');
  await opened(second, 'West');
  const goal = 'Help hikers find a route on their first visit.';
  await first.goto(saved + '/sources');
  await first.getByLabel('Product goal *', { exact: true }).fill(goal);
  const click = name => first.getByRole('button', { name, exact: true }).click();
  await click('Save goal');
  const why = first.getByText('Why this check?', { exact: true });
  await why.click();
  await click('Correct this');
  await first.getByLabel('Who does this affect?').selectOption('People on phones');
  await click('Save correction');
  const undo = first.getByRole('button', { name: 'Undo correction' });
  await undo.waitFor();
  await first.setViewportSize({ width: 390, height: 840 });
  await first.goto(saved);
  await opened(first, 'East');
  await first.getByText(goal, { exact: true }).waitFor();
  await why.click();
  await undo.waitFor();
  assert.equal(await first.evaluate(() => document.documentElement.scrollWidth), 390);
  await second.goto(origin + '/west/assets/example.com/sources');
  await opened(second, 'West');
  await second.getByRole('region', { name: 'Data sources', exact: true }).waitFor();
  assert.equal(await second.getByText(goal, { exact: true }).count(), 0);
  assert.equal(await second.getByRole('button', { name: 'Save goal' }).count(), 0);
  await undo.click();
  await first.getByRole('button', { name: 'Correct this', exact: true }).waitFor();
  await first.setViewportSize({ width: 1280, height: 840 });
  console.log('Two 16-product portfolios, shared goal, phone correction, viewer isolation and undo verified.');
  await account(first).click();
  await first.getByRole('button', { name: 'Switch workspace' }).click();
  await first.getByRole('button', { name: 'West workspace viewer' }).click();
  await first.waitForURL(origin + '/west');
  await opened(first, 'West');
  await second.goto(origin + '/system');
  await chooser(second);
  await context.close();
  console.log('Invitation, saved product after sign-in, two tabs, workspace switch and reserved system path verified.');
}

// Sample white behind the guide so artwork, theme and text cannot affect the
// result. Suppress shadows to catch a missing backdrop even with the tip in place.
async function checkSpotlight(tab, ...targets) {
  await tab.locator('#boot-splash').waitFor({ state: 'detached' });
  const points = await Promise.all(targets.map(async target => {
    const box = await target.boundingBox();
    assert.ok(box);
    return [box.x + box.width / 2, box.y + box.height / 2];
  }));
  const image = await tab.screenshot({ scale: 'css', animations: 'disabled', style: `
    * { box-shadow: none !important; }
    body::after { content: ""; position: fixed; inset: 0; background: white; z-index: 34; pointer-events: none; }
  ` });
  const [corner, ...samples] = await tab.evaluate(async ({ png, points }) => {
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    return [[2, 2], ...points].map(([x, y]) => ctx.getImageData(x, y, 1, 1).data[0]);
  }, { png: image.toString('base64'), points });
  assert.ok(corner >= 110 && corner <= 160 && samples.every(value => value > 240),
    `Expected half shade and clear context and controls, got ${corner} and ${samples}`);
}

async function rehearse(link, cluster, app, beforeDemo) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = JOURNEY_BROWSERS;
  const { chromium } = createRequire(new URL('../../apps/tower/package.json', import.meta.url))('@playwright/test');
  if (!/^http:\/\/127\.0\.0\.1:\d{4,5}\/demo\/present#key=[a-f0-9]{64}$/u.test(link)) throw new Error('Local presenter link required.');
  const { origin, pathname } = new URL(link);
  const home = origin + pathname.slice(0, -8);
  const data = home + '/data/';
  const browser = await chromium.launch({ args: ['--disable-background-networking', '--disable-component-update'] });
  const blocked = [], errors = [];
  try {
    async function isolated() {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 840 } });
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        blocked.push(url.origin);
        return route.abort();
      });
      context.on('page', page => page.on('pageerror', error => errors.push(error.name)));
      return context;
    }
    await customerLinks(await isolated(), origin, cluster, app);
    beforeDemo();
    const visitor = await isolated(), presenter = await isolated();
    const page = await presenter.newPage(), publicPage = await visitor.newPage();
    page.setDefaultTimeout(15000);
    const button = name => page.getByRole('button', { name, exact: typeof name === 'string' });
    const click = name => button(name).click();
    const heading = name => page.getByRole('heading', { name }).first().waitFor({ timeout: 100000 });
    const get = (context, path) => context.request.get(data + path, { maxRedirects: 0 });
    const state = async () => (await get(presenter, 'p/state')).json();
    const submit = (context, revision, command, from = origin) => context.request.post(data + 'p/act', {
      data: { command, revision }, headers: { origin: from }, maxRedirects: 0,
    });
    const open = async name => {
      const [example] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name, exact: true }).click()]);
      await example.waitForLoadState();
      return example;
    };
    async function trail(above) {
      const example = await open('Open Trail Notes');
      const sections = await example.locator('section').allTextContents();
      assert.equal(sections.length, 2);
      assert.match(sections[above ? 0 : 1], /Route map/u);
      await example.getByRole('link', { name: 'Open full map' }).click();
      await example.getByRole('heading', { name: 'Bluff Trail map' }).waitFor();
      await example.close();
    }
    async function guide(broken) {
      const example = await open('Open Pinwell help');
      const [response] = await Promise.all([
        example.waitForResponse(res => res.request().isNavigationRequest()),
        example.getByRole('link', { name: /Save a paper/u }).click(),
      ]);
      assert.equal(response.status(), broken ? 404 : 200);
      if (!broken) assert.match(await example.locator('body').innerText(), /Save to Pinwell/u);
      await example.close();
    }
    const publicState = async () => (await get(visitor, 'public')).json();
    const initial = await publicState();
    assert.equal(initial.visitor, true);
    assert.deepEqual(initial.assets.map(asset => asset.id), ['trailnotes.example', 'pinwell.example']);
    await publicPage.goto(origin);
    await publicPage.locator('#sign-in-email').waitFor();
    const escaped = [];
    visitor.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() !== 'GET' || path.startsWith('/api/')) escaped.push(path);
    });
    await publicPage.getByRole('link', { name: 'Explore the demo' }).click();
    await publicPage.waitForURL(home);
    const welcome = tab => tab.getByRole('dialog', { name: 'Welcome to Notice', exact: true });
    const decision = tab => tab.getByRole('link', { name: 'Review decision', exact: true });
    await welcome(publicPage).waitFor();
    for (const path of ['p/state', 'p/example/pinwell', 'p/state?workspace=east']) {
      assert.equal((await get(visitor, path)).status(), 403);
    }
    // Someone opening a shared decision can ask for the introduction and
    // dismiss it without losing the original page.
    const shared = await visitor.newPage();
    const sharedPath = home + '/tasks/pw-help?project=pinwell.example';
    await shared.goto(sharedPath);
    const choice = shared.getByRole('radio', { name: /Use the new guide/u });
    await choice.waitFor();
    assert.equal(await welcome(shared).isVisible(), false);
    await shared.getByRole('button', { name: 'Take a tour', exact: true }).click();
    await welcome(shared).waitFor();
    await shared.keyboard.press('Escape');
    await welcome(shared).waitFor({ state: 'hidden' });
    assert.equal(shared.url(), sharedPath);
    assert.ok(await choice.isVisible());
    await shared.close();

    const other = await visitor.newPage();
    await other.setViewportSize({ width: 390, height: 844 });
    await other.goto(home);
    await welcome(other).waitFor();
    const answer = async (tab, option) => {
      await tab.getByRole('radio', { name: option }).click();
      await tab.getByRole('button', { name: 'Answer', exact: true }).click();
      await tab.getByRole('button', { name: 'Undo', exact: true }).first().waitFor();
      await tab.getByRole('button', { name: 'Undo', exact: true }).first().waitFor({ state: 'hidden', timeout: 12000 });
    };
    const started = tab => tab.locator('a[href^="/demo/tasks/tn-test"]').filter({ hasText: 'In progress' });
    async function tour(tab, restart) {
      const intro = welcome(tab);
      const guide = tab.getByRole('region', { name: 'Demo tour', exact: true });
      const press = (name, scope = guide) => scope.getByRole('button', { name, exact: true }).click();
      assert.equal(await intro.evaluate(node => node.scrollTop), 0);
      const explanation = await intro.innerText();
      assert.match(explanation, /Trail Notes/u);
      assert.match(explanation, /Pinwell/u);
      if (restart) await tab.keyboard.press('Control+k');
      await press(restart ? 'Explore on my own' : 'Start tour', intro);
      await intro.waitFor({ state: 'hidden' });
      if (restart) {
        await decision(tab).waitFor();
        const palette = tab.getByRole('dialog', { name: 'Search pages and products' });
        assert.equal(await palette.isVisible(), false);
        await tab.keyboard.press('Control+k');
        await palette.waitFor();
        await tab.keyboard.press('Escape');
        await palette.waitFor({ state: 'hidden' });
        assert.equal(await guide.isVisible(), false);
        await tab.reload();
        await tab.getByRole('button', { name: 'Take a tour', exact: true }).waitFor();
        assert.equal(await intro.isVisible(), false);
        assert.equal(await guide.isVisible(), false);
        await press('Take a tour', tab);
      }
      await guide.waitFor();
      if (restart) {
        await press('Open navigation', tab);
        const drawer = tab.getByRole('dialog', { name: 'Navigation' });
        await drawer.waitFor();
        await tab.keyboard.press('Escape');
        await drawer.waitFor({ state: 'hidden' });
        assert.ok(await guide.isVisible());
      }
      const box = await guide.boundingBox();
      const { width, height } = tab.viewportSize();
      assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height);
      const choice = tab.getByRole('radio', { name: /Test the map first/u });
      const task = home + '/tasks/tn-map1?project=trailnotes.example';
      await checkSpotlight(tab, tab.locator('#today-title'), decision(tab), tab.getByRole('button', { name: 'Leave pending' }));
      if (!restart) {
        await press('Next');
        await tab.waitForURL(task);
        await choice.waitFor();
        await press('Back');
        await tab.waitForURL(home);
        await tab.reload();
        await guide.waitFor();
        assert.equal(await intro.isVisible(), false);
      }
      await decision(tab).click();
      await tab.waitForURL(task);
      if (restart) {
        await choice.waitFor();
        await tab.reload();
      }
      await choice.waitFor();
      const question = tab.locator('main [data-task-page] h1');
      const submit = tab.getByRole('button', { name: 'Answer', exact: true });
      await checkSpotlight(tab, question, choice, submit);
      if (restart) {
        await choice.click();
        await press('Answer', tab);
        const undo = tab.getByRole('button', { name: 'Undo', exact: true }).first();
        await undo.waitFor();
        await guide.waitFor({ state: 'hidden' });
        await undo.click();
        await guide.waitFor();
        await tab.setViewportSize({ width: 375, height: 667 });
        await guide.locator('[aria-expanded="false"]').waitFor();
        await checkSpotlight(tab, question, choice, submit);
        await tab.setViewportSize({ width, height });
      }
      await press('Next');
      await tab.waitForURL(home + '/agents');
      await tab.getByRole('region', { name: 'Connected agents' }).waitFor();
      assert.equal(await started(tab).count(), 0);
      const test = tab.locator('main a[href^="/demo/tasks/tn-test"]').first();
      await test.waitFor();
      await checkSpotlight(tab, tab.locator('main article:has(a[href^="/demo/tasks/tn-test"]) h2'), test);
      await press('Next');
      const repair = tab.getByRole('radio', { name: /Use the new guide/u });
      await repair.waitFor();
      await checkSpotlight(tab, question, repair, submit);
      await press('Back');
      await test.waitFor();
      await press('Back');
      await tab.waitForURL(task);
      await choice.waitFor();
      await press('End tour');
      await guide.waitFor({ state: 'hidden' });
    }
    await tour(publicPage, false);
    await publicPage.reload();
    await answer(publicPage, /Test the map first/u);
    await publicPage.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Agents' }).click();
    await started(publicPage).waitFor();
    await publicPage.reload();
    await started(publicPage).waitFor();
    await tour(other, true);
    await answer(other, /Keep directions first/u);
    await other.goto(home + '/agents');
    await other.getByRole('region', { name: 'Connected agents' }).waitFor();
    assert.equal(await started(other).count(), 0);
    assert.equal(await other.evaluate(() => document.documentElement.scrollWidth), 390);
    await other.goto(home + '/assets/pinwell.example/tasks');
    const pinwellDecision = other.locator('main a[href*="/tasks/pw-help"]').first();
    await pinwellDecision.click();
    await other.waitForURL(home + '/tasks/pw-help');
    await other.getByRole('radio', { name: /Use the new guide/ }).waitFor();
    await other.getByRole('button', { name: 'Reset demo' }).click();
    await other.getByRole('button', { name: 'Reset now' }).click();
    await other.waitForURL(home);
    await welcome(other).getByRole('button', { name: 'Explore on my own', exact: true }).click();
    await welcome(other).waitFor({ state: 'hidden' });
    await decision(other).waitFor();
    assert.equal(await decision(other).getAttribute('href'), '/demo/tasks/tn-map1?project=trailnotes.example');
    await publicPage.reload();
    await started(publicPage).waitFor();
    // Return to an approved test. Its time controls must leave the tour
    // navigable all the way to the second product.
    const tip = publicPage.getByRole('region', { name: 'Demo tour', exact: true });
    const advance = name => tip.getByRole('button', { name, exact: true }).click();
    await publicPage.getByRole('button', { name: 'Take a tour', exact: true }).click();
    await publicPage.waitForURL(home);
    await advance('Next');
    await publicPage.locator('[data-task-choice]').waitFor();
    await advance('Next');
    await advance('Jump to day 7');
    await advance('Jump to day 28');
    await publicPage.locator('.trial-next').click();
    await publicPage.getByRole('button', { name: 'Resume tour', exact: true }).click();
    await publicPage.locator('.trial-next').waitFor();
    await advance('Next');
    await publicPage.waitForURL(home + '/agents');
    const followUp = publicPage.locator('main li > a[href^="/demo/tasks/tn-taps"]');
    await followUp.waitFor();
    assert.match(await tip.textContent(), /62\.4%/u);
    await checkSpotlight(publicPage, followUp);
    await followUp.click();
    const assignment = publicPage.locator('main [data-task-page] h1');
    await assignment.waitFor();
    const title = await assignment.innerText();
    assert.equal((await publicPage.reload()).status(), 200);
    assert.equal(await assignment.innerText(), title);
    await publicPage.getByRole('button', { name: 'Resume tour', exact: true }).click();
    await followUp.waitFor();
    await advance('Next');
    await publicPage.getByRole('radio', { name: /Use the new guide/u }).waitFor();
    await advance('Back');
    await followUp.waitFor();
    await advance('Back');
    await publicPage.locator('.trial-next').waitFor();
    await publicPage.keyboard.press('Escape');
    await tip.waitFor({ state: 'hidden' });
    assert.deepEqual(escaped, []);
    assert.deepEqual(await publicState(), initial);
    console.log('Guided tour, alternative decisions, agent handoff and isolated reset verified.');
    await page.goto(link);
    await button('Hold off').waitFor();
    assert.equal(new URL(page.url()).hash, '');
    const initialPresenter = await state();
    assert.deepEqual(initialPresenter.assets, initial.assets);
    const initialRevision = initialPresenter.revision;
    assert.equal((await get(presenter, 'p/state?workspace=west')).status(), 403);
    await click('Pause agents');
    await button('Resume agents').waitFor();
    assert.equal(await button('Approve 28-day test').isDisabled(), true);
    await click('Resume agents');
    assert.equal((await submit(visitor, initialRevision, 'approve')).status(), 403);
    assert.equal((await submit(presenter, initialRevision, 'approve', 'https://example.com')).status(), 403);
    async function pinwell(pass) {
      await click(/^Pinwell ·/u);
      await page.reload();
      await page.waitForURL(home + '/present/products/pinwell');
      await guide(true);
      if (pass === 1) {
        await click('Pause Pinwell');
        await button('Resume Pinwell').waitFor();
        assert.equal(await button('Allow one repair').isDisabled(), true);
        await click('Resume Pinwell');
        await click('Allow one repair');
        await click('Withdraw permission');
        await button('Allow one repair').waitFor();
        await guide(true);
      }
      if (pass === 2) {
        await click('Check first');
        await button('Use this guide').waitFor({ timeout: 100000 });
        await guide(true);
        const preview = await open('Preview guide');
        assert.match(await preview.locator('body').innerText(), /Save to Pinwell/u);
        await preview.close();
        await click('Use this guide');
      } else await click('Allow one repair');
      await heading(/guide opens again/u);
      await guide(false);
      const { fixed, pinwellTask } = await state();
      assert.equal(fixed, true);
      assert.equal((await get(visitor, 'p/task/' + pinwellTask)).status(), 403);
      const task = page.locator('summary:visible');
      await task.getByText('Complete').waitFor();
      await task.click();
      await page.locator('details.nd-record h3:visible').waitFor();
      await click('Activity');
      await page.getByText('Agent and cost', { exact: false }).first().click();
      await page.getByText(/input tokens and/u).waitFor();
      console.log('Pinwell', pinwellTask, '404 → 200, verified task');
      if (pass === 2) {
        await page.getByText('Try a separate release').click();
        for (const [button, text] of [['Break Directions', 'The previous version works again.'],
          ['Fail the recovery check', 'Recovery could not be verified.'], ['Compare first saves', 'The result is too uncertain.']]) {
          await click(button);
          await heading(text);
        }
        assert.equal((await state()).result.total, 6240);
      }
      await click('Today');
    }
    for (let pass = 1; pass <= 2; pass++) {
      const start = performance.now();
      if (pass === 1) await pinwell(pass);
      const before = await state();
      await click('Hold off');
      await button('Review again').waitFor();
      await page.reload();
      await click('Review again');
      assert.equal((await submit(presenter, before.revision, 'approve')).status(), 409);
      await click('See why');
      await trail(false);
      await click('Approve 28-day test');
      await button('Load day 7').waitFor();
      await trail(true);
      await page.locator('summary:visible').click();
      await page.locator('details.nd-record h3:visible').waitFor();
      const { trailTask } = await state();
      await click('Load day 7');
      await button('Load day 28').waitFor();
      const early = await state();
      assert.equal(early.result.total, 1590);
      assert.equal(early.result.verdict, 'early');
      await click('Load day 28');
      await page.locator('summary:visible').getByText('Complete').waitFor();
      const complete = await state();
      assert.equal(complete.result.total, 6240);
      assert.equal(complete.result.change, 4);
      assert.equal(complete.result.verdict, 'missed');
      assert.equal(complete.trailTask, trailTask);
      const task = await (await get(presenter, 'p/task/' + trailTask)).json();
      assert.ok(task.comments.some(text => text.includes('6,240')));
      console.log('Trail Notes', trailTask, 'hold → reload → approve →', early.result.total, '→', complete.result.total, 'goal missed');
      await click('Today');
      if (pass === 2) await pinwell(pass);
      await page.getByText('Weekly review', { exact: true }).click();
      await click('Put first');
      await click('Update draft');
      await click('Undo');
      await page.reload();
      await button('Reset demo').waitFor();
      assert.equal((await state()).fixed, true);
      await click('Reset demo');
      await click('Reset now');
      await button('Hold off').waitFor();
      const fresh = await state();
      assert.equal(fresh.example, null);
      assert.equal(fresh.fixed, false);
      assert.equal(fresh.trailTask, null);
      assert.equal((await get(presenter, 'p/task/' + trailTask)).status(), 403);
      assert.equal((await submit(presenter, before.revision, 'approve')).status(), 409);
      assert.deepEqual(await publicState(), initial);
      console.log('Pass', pass, 'including reset', Math.round(performance.now() - start), 'ms');
    }
    await button('Today').focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await page.waitForURL(home + '/present/products');
    for (const width of [320, 390, 1024, 1440]) {
      await page.setViewportSize({ width, height: 840 });
      await page.emulateMedia({ colorScheme: width === 390 || width === 1024 ? 'dark' : 'light' });
      for (const action of ['Today', 'Products', /^Pinwell ·/u, 'Activity']) {
        await click(action);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      }
    }
    assert.deepEqual(blocked, []);
    assert.deepEqual(errors, []);
    console.log('Visitor unchanged. No page errors or off-origin browser requests.');
  } finally { await browser.close(); }
}
