import { test, expect } from '../journey-test';
import { mockHostedOwner } from '../hosted-owner';
import { PR_SMOKE } from '../fixtures';
import { applyRunCommand, newRunControl, noteAgentCall, runControlView, type AgentRun, type AgentWorkPause, type RunCommand, type RunControl } from '../../shared/agent-runs';

const OWNER = '11111111-1111-4111-8111-111111111111', WORKFLOW = '22222222-2222-4222-8222-222222222222';

test.beforeEach(async ({ request }) => { expect((await request.post('/__journey/reset')).ok()).toBe(true); });

test('a stop stays requested until the agent confirms it, and taking over ends its assignment', { tag: PR_SMOKE }, async ({ page }, info) => {
  const now = Date.now(), at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const opened = (clientId: string, minutes: number) => noteAgentCall(newRunControl(), { clientId, principalId: OWNER }, now - minutes * 60_000)!;
  let held: RunControl = opened('example-reviewer', 6);
  let pause: AgentWorkPause = { version: 0, all: false, products: [] };
  const writes: unknown[] = [];
  const run = (id: string, name: string, control: RunControl, change: Partial<AgentRun> = {}): AgentRun => ({ id, workflowId: WORKFLOW, workflowEnabled: true, name,
    purpose: 'Which search result or page needs attention?', products: ['example.com'], source: 'manual', retryOf: null, createdAt: at(90), completedAt: null, outcome: null, summary: null,
    findings: 0, evidence: 3, finishedBy: null, taskId: null, control: runControlView(control, OWNER), mayPublish: false, ...change });
  const finishedBy = { kind: 'agent', clientId: 'example-reviewer', own: true } as const;
  await mockHostedOwner(page);
  await page.route('**/api/analysis-workflows/agent-work', route => {
    if (route.request().method() === 'POST') {
      const { paused } = route.request().postDataJSON();
      pause = { ...pause, version: pause.version + 1, all: paused };
      return route.fulfill({ json: { pause } });
    }
    return route.fulfill({ json: { generatedAt: at(0), more: { open: false, finished: false, unread: false }, checks: [], pause, runs: [
      run('current', 'Weekly search review', held), run('quiet', 'Search and AI visibility', opened('example-client', 200)), run('new', 'Booking page review', newRunControl(), { createdAt: at(3) }),
      run('ended', 'Autumn trail review', applyRunCommand(opened('example-reviewer', 300), { action: 'stop' }, OWNER, now)!, { outcome: 'failed', summary: 'Stopped when asked.', completedAt: at(280), finishedBy }),
      run('done', 'Trail map review', opened('example-reviewer', 400), { outcome: 'findings', findings: 1, summary: 'One page lost clicks while its impressions held.', completedAt: at(380), finishedBy }),
    ] } });
  });
  await page.route('**/runs/current/control', route => {
    const { assignment, action } = route.request().postDataJSON();
    writes.push({ assignment, action });
    if (assignment !== held.assignment) return route.fulfill({ status: 409, json: { error: 'analysis_run_reassigned' } });
    held = applyRunCommand(held, { action } as RunCommand, OWNER, Date.now())!;
    return route.fulfill({ json: { control: runControlView(held, OWNER) } });
  });

  await page.goto('/agents');
  const history = page.getByRole('region', { name: 'Work history' });
  await expect(page.locator('#boot-splash')).toHaveCount(0);
  await expect(history.getByRole('region', { name: 'Stalled work' })).toContainText('No recent report');
  await expect(history.getByRole('region', { name: 'Waiting work' })).toContainText('Waiting for an agent');
  await expect(history.getByRole('region', { name: 'Finished work' })).toContainText('Confirmed stopped');
  await expect(history.getByRole('region', { name: 'Finished work' })).toContainText('Reported finished');
  await history.getByText('Weekly search review').click();
  const row = history.getByRole('listitem').filter({ hasText: 'Weekly search review' });
  await expect(row).toContainText('Reported in progress');
  await expect(row).toContainText('Codex');

  await row.getByRole('button', { name: 'Ask to stop' }).click();
  await row.getByRole('form').getByRole('button', { name: 'Ask to stop' }).click();
  await expect(row.locator('summary')).toContainText('Stop requested');
  await expect(row).toContainText('That confirmation has not arrived.');
  const shot = async (name: string) => {
    const path = info.outputPath(`${name}.png`);
    await page.screenshot({ path, fullPage: true, animations: 'disabled' });
    await info.attach(name, { path, contentType: 'image/png' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  };
  await shot('stop-requested');

  await row.getByRole('button', { name: 'Take over' }).click();
  await row.getByRole('form').getByRole('button', { name: 'Take over' }).click();
  await expect(row.locator('summary')).toContainText('Taken over by a person');
  await expect(row).toContainText('may still be running. Notice refuses its results.');
  await row.getByRole('button', { name: 'Hand to an agent' }).click();
  await expect(row.getByRole('combobox', { name: 'Who does it' })).toContainText('Codex');
  await shot('taken-over');
  expect(writes).toEqual([{ assignment: 1, action: 'stop' }, { assignment: 1, action: 'take-over' }]);

  await history.getByRole('button', { name: 'Pause all agent work' }).click();
  await history.getByRole('button', { name: 'Confirm: Pause all agent work' }).click();
  await expect(history).toContainText('All agent work is paused.');
  await expect(history.getByRole('region', { name: 'Waiting work' })).toContainText('Paused');
  await expect(history.getByRole('button', { name: 'Resume agent work' })).toBeVisible();
});
