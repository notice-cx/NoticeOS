import { backupEvidenceFromReport } from '../../../packages/contract/src/backup-evidence.mts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within, waitFor } from './render';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WorkflowsRoute from '@/routes/WorkflowsRoute';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { WORKFLOW_DEFINITIONS, workflowState, type WorkflowsPayload, type WorkflowRun } from '@shared/workflows';
import { buildWorkflowHistory, createWorkflowHistoryReader, manualRecords } from '../vite/workflow-history';
import { captureWorkflowOutput } from '../../../scripts/workflow-output.mts';
import { readManualRuns } from '../vite/scheduled-jobs-lane';
import { WorkflowStages } from '@/components/WorkflowVisuals';
import { formatNextRun, utcRunReference } from '@shared/scheduled-jobs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

vi.mock('@/hooks/useWall', () => ({ useWall: () => ({ data: { assets: [] } }) }));
vi.mock('@/hooks/useConfigWritable', () => ({ useConfigWritable: () => ({ writable: true, reason: null }) }));
// Which sources are connected decides where a collection's schedule link
// goes. None, unless a test connects one.
const connections = vi.hoisted(() => ({ connected: [] as string[] }));
vi.mock('@/hooks/useConnections', () => ({
  useConnections: () => ({
    credentials: new Map(connections.connected.map((provider) => [provider, {
      provider, source: 'store', fields: [], assetsHeld: [], missingFields: [], auth: null, metadata: null, keyVersion: null,
      createdAt: null, updatedAt: null, lastUsedAt: null, lastOkAt: '2026-09-09T12:00:00.000Z', lastError: null,
    }])),
    items: [],
  }),
}));
const now = Date.parse('2026-09-09T16:25:00.000Z');
const records = [
  { job: 'cron */15 * * * *', at: '2026-09-09T16:15:00.000Z', outcome: 'ran', ms: 500 },
  { job: 'backup', at: '2026-09-09T04:00:00.000Z', outcome: 'failed', ms: 1000 },
  { job: 'cron 10,30,50 * * * *', at: '2026-09-09T16:10:00.000Z', outcome: 'skipped', ms: 1 },
];
const trace: WorkflowRun = { id: 'counters@2026-09-09T16:15:00.000Z', workflowId: 'counters', definitionVersion: 1,
  startedAt: '2026-09-09T16:15:00.000Z', finishedAt: '2026-09-09T16:15:00.500Z', state: 'failed', steps: [
    { id: 'config', attempt: 1, startedAt: '2026-09-09T16:15:00.000Z', finishedAt: '2026-09-09T16:15:00.010Z', state: 'succeeded' },
    { id: 'google', attempt: 1, startedAt: '2026-09-09T16:15:00.010Z', finishedAt: '2026-09-09T16:15:00.500Z', state: 'failed', summary: 'One collection failed.' },
  ] };
let client: QueryClient;
let data: WorkflowsPayload;
function mount(url = '/health/operations') {
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[url]}><Routes><Route path="/health/operations/:id?" element={<WorkflowsRoute surface="system" />} /><Route path="/workflows/:id?" element={<WorkflowsRoute />} /></Routes></MemoryRouter></QueryClientProvider>);
}
beforeEach(() => {
  connections.connected = [];
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  data = { overrides: null, runtimeFresh: true, observationsFresh: true, generatedAt: new Date(now).toISOString(), historyAvailable: true,
    runtime: { updatedAt: new Date(now).toISOString(), error: null, jobs: WORKFLOW_DEFINITIONS.filter(w => !w.customerOnly).map((w) => ({ id: w.id, enabled: true, cron: w.cron, nextRun: '2026-09-10T04:00:00Z' })) },
    ...buildWorkflowHistory(records, [trace], [], now) };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const selected = new URL(url, 'http://localhost').searchParams.get('run');
    return new Response(JSON.stringify({ ...data, selectedRun: selected === trace.id ? trace : selected ? data.workflows.flatMap((w) => w.runs).find((r) => r.id === selected) ?? null : null }));
  }));
});
afterEach(() => {
  window.localStorage.clear(); cleanup(); client.clear(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('workflow operating surface', () => {
  it('identifies history omitted from a backup without reading live workflow status', async () => {
    const id = '10000000-0000-4000-8000-000000000000';
    const fetch = vi.fn<typeof globalThis.fetch>();
    const runtime = createBrowserRuntime({ mode: 'hosted', clientGeneration: 1, principalId: id, sessionId: id, workspaceId: id },
      { origin: window.location.origin, fetch, sendAnswer: async () => {} });
    try {
      render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Copied workspace', workspaceRole: 'owner', backupPreview: true }}>
        <QueryClientProvider client={client}><MemoryRouter initialEntries={['/workflows']}>
          <Routes><Route path="/workflows/:id?" element={<WorkflowsRoute />} /></Routes>
        </MemoryRouter></QueryClientProvider>
      </BrowserRuntimeProvider>);
      expect(screen.getByRole('status')).toHaveAttribute('data-status-for', 'preview:workflow-history');
      expect(screen.queryByText('No recorded runs')).toBeNull();
      fireEvent.click(screen.getByRole('tab', { name: 'Schedule' }));
      expect(screen.getByRole('status')).toHaveAttribute('data-status-for', 'preview:schedule');
      expect(fetch).not.toHaveBeenCalled();
    } finally { runtime.retire(); }
  });
  it.each([
    ['/health/operations/backup', 'Background operations', '/health/operations'],
    ['/workflows/notifications', 'Workflows', '/workflows'],
  ])('distinguishes a missing summary from a pending read at %s', async (url, list, path) => {
    data.workflows = [];
    mount(url);
    expect(await screen.findByRole('status')).toHaveAttribute('data-status-for', 'read:workflow-summary');
    expect(screen.getByRole('link', { name: list })).toHaveAttribute('href', path);
    expect(screen.queryByRole('button', { name: /^Run / })).toBeNull();
  });
  it('does not report a backup in progress when no run has been recorded', async () => {
    data = { ...data, ...buildWorkflowHistory([], [], [], now) };
    mount('/health/operations/backup');
    expect(await screen.findByRole('heading', { name: 'No backup run available' })).toBeVisible();
    expect(screen.queryByText('Backup in progress')).toBeNull();
    expect(screen.queryByText('Loading this run’s backup evidence.')).toBeNull();
  });
  it('lists a paused customer job on the schedule and reserves unavailable collectors for history', async () => {
    data.runtime = { ...data.runtime!, onlyListedJobs: true, registeredJobs: ['asset-zero'],
      jobs: [{ id: 'asset-zero', enabled: false, cron: '0 3 * * *', nextRun: null }] };
    mount('/health/operations/schedule');
    expect(await screen.findByRole('link', { name: 'Notice report' })).toBeVisible();
    expect(screen.getByText('No upcoming run')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Live traffic and counters' })).toBeNull();
    cleanup();
    mount('/health/operations');
    expect(await screen.findByRole('link', { name: 'Live traffic and counters' })).toBeVisible();
  });
  it('reserves Workflows for intentional operator automations and scopes the counts and categories', async () => {
    mount('/workflows');
    expect(await screen.findByRole('link', { name: 'Search review tasks' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Operator notifications' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Task board refresh' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Backups' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Business signals' })).toBeNull();
    expect(screen.queryByText(/4 of 4 workflows/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Search workflows'), { target: { value: 'Operator notifications' } });
    expect(screen.getByText('1 of 4 workflows')).toBeInTheDocument();
  });
  it('excludes retired workflow runs from history and attention counts', () => {
    const startedAt = new Date(now - 60_000).toISOString();
    const id = `push-state@${startedAt}`;
    const retired = { ...trace, id, workflowId: 'push-state', startedAt };
    const history = buildWorkflowHistory([{ job: 'push-state', at: startedAt, ms: 1000, outcome: 'failed' }], [retired], [], now, id);
    expect(history.workflows.some(workflow => workflow.id === 'push-state')).toBe(false);
    expect(history.selectedRun).toBeNull();
  });
  it('preserves legacy execution links when an operation moves to System Health', async () => {
    mount(`/workflows/counters?run=${encodeURIComponent(trace.id)}`);
    expect(await screen.findByRole('region', { name: 'Run failure' })).toHaveTextContent('One collection failed.');
    expect(screen.getByRole('link', { name: 'Background operations' })).toHaveAttribute('href', '/health/operations');
  });
  it('lists latest runs first and re-sorts by what needs attention', async () => {
    mount();
    const links = await screen.findAllByRole('link', { name: /Backups|Live traffic and counters/ });
    expect(links[0]).toHaveTextContent('Live traffic and counters');
    expect(screen.getByRole('link', { name: '10 minutes ago' })).toHaveAttribute('title', 'Wed, Sep 9, 16:15 UTC');
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort operations' }), { target: { value: 'attention' } });
    expect(screen.getAllByRole('link', { name: /Backups|Live traffic and counters/ })[0]).toHaveTextContent('Backups');
  });
  // Split from the case above: one mount and seven re-renders of the whole
  // list can pass vitest's 5 s limit on a busy machine.
  it('filters by provider search and by state, including inactive workflows', async () => {
    mount();
    fireEvent.change(await screen.findByPlaceholderText('Search operations…'), { target: { value: 'posthog' } });
    expect(screen.getByRole('link', { name: 'Product analytics archives' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Backups' })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Search operations…'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Operation state'), { target: { value: 'failed' } });
    expect(screen.getByRole('link', { name: 'Backups' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Ad revenue' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Operation state'), { target: { value: 'inactive' } });
    expect(screen.getByRole('link', { name: 'Ad revenue' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Backups' })).toBeNull();
  });
  it('restores sorting from the URL and orders upcoming executions before unscheduled ones', async () => {
    data.runtime!.jobs.find((job) => job.id === 'backup')!.nextRun = '2026-09-09T17:00:00Z';
    data.runtime!.jobs.find((job) => job.id === 'counters')!.enabled = false;
    mount('/health/operations?sort=next');
    expect(await screen.findByRole('combobox', { name: 'Sort operations' })).toHaveValue('next');
    expect((await screen.findAllByRole('link', { name: /Backups|Live traffic and counters/ }))[0]).toHaveTextContent('Backups');
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort operations' }), { target: { value: 'name' } });
    expect(screen.getAllByRole('link', { name: /Ad revenue|Backups/ })[0]).toHaveTextContent('Ad revenue');
  });
  it('groups by operational purpose and allows a flat view without changing sort', async () => {
    mount();
    expect(await screen.findByRole('heading', { name: /Business signals/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /System maintenance/ })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Business signals' })).toHaveTextContent('1 failed');
    fireEvent.change(screen.getByRole('combobox', { name: 'Group operations' }), { target: { value: 'flat' } });
    expect(screen.queryByRole('heading', { name: /Business signals/ })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Sort operations' })).toHaveValue('latest');
    fireEvent.change(screen.getByRole('combobox', { name: 'Operation category' }), { target: { value: 'Asset health' } });
    expect(screen.getByRole('link', { name: 'Search accessibility checks' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Backups' })).toBeNull();
  });
  it('opens a category link saved before its label changed, under the current label', async () => {
    mount('/health/operations?group=Asset+health');
    const category = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Operation category' });
    expect(category).toHaveValue('Asset health');
    expect(category.selectedOptions[0]).toHaveTextContent('Product health');
    expect(screen.getByRole('region', { name: 'Product health' })).toContainElement(screen.getByRole('link', { name: 'Search accessibility checks' }));
    expect(screen.queryByRole('link', { name: 'Backups' })).toBeNull();
  });
  it('does not show stale runtime as active or successful current operation', async () => {
    data.runtimeFresh = false;
    mount();
    expect(await screen.findByText(/can’t confirm what’s running/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Check system health' })).toHaveAttribute('href', '/health');
    const listed = WORKFLOW_DEFINITIONS.filter((workflow) => !workflow.customerOnly && workflow.surface === 'system');
    expect(screen.getAllByText('Unconfirmed')).toHaveLength(listed.filter(workflow => !workflow.manualOnly).length);
    expect(screen.getAllByText('Unknown')).toHaveLength(listed.length);
    // A failure on record stays first while no state can be confirmed.
    expect(screen.getByRole('heading', { name: /^[1-9]\d* of \d+ operations failed$/ })).toBeVisible();
    expect(screen.getAllByText('Last run failed').length).toBeGreaterThan(0);
  });
  it('names the product a silent scheduler’s open failure is for, not the later run that succeeded', async () => {
    const later: WorkflowRun = { ...trace, id: 'later', site: 'Beta', state: 'succeeded', steps: null,
      startedAt: '2026-09-09T16:30:00.000Z', finishedAt: '2026-09-09T16:30:01.000Z' };
    const earlier: WorkflowRun = { ...trace, site: 'Alpha' };
    data = { ...data, ...buildWorkflowHistory([], [later], [], now), runtimeFresh: false };
    data.workflows = data.workflows.map((summary) => summary.id === trace.workflowId
      ? { ...summary, unresolved: earlier, failingSites: ['Alpha'] } : summary);
    mount();
    expect(await screen.findByRole('heading', { name: /^1 of \d+ operations failed$/ })).toBeVisible();
    expect(screen.getByText('Failed for Alpha')).toBeVisible();
    expect(screen.queryByText('Last run failed')).toBeNull();
    cleanup(); client.clear();
    data.workflows = data.workflows.map(({ failingSites: _sites, ...summary }) => summary);
    mount();
    expect(await screen.findByText('An earlier run failed')).toBeVisible();
    expect(screen.queryByText('Last run failed')).toBeNull();
  });
  it('says the status is unknown, once, when the scheduler is silent and no failure is on record', async () => {
    data = { ...data, ...buildWorkflowHistory([], [], [], now), runtimeFresh: false };
    mount('/workflows');
    expect(await screen.findByRole('heading', { name: 'Workflow status is unknown' })).toBeVisible();
    expect(screen.getAllByText(/scheduler hasn’t reported recently/)).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Check system health' })).toHaveAttribute('href', '/health');
    expect(screen.queryByText(/need attention/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Review issues' })).toBeNull();
    expect(screen.queryByText('Last run failed')).toBeNull();
  });
  it('lists only the ingest’s jobs for an installation whose runner runs no host lanes', async () => {
    // A runner without host lanes (the hosted scheduler): no task hub, push state or offsite
    // backup, so none of them is listed or counted unconfirmed.
    const ingest = WORKFLOW_DEFINITIONS.filter((w) => !w.customerOnly && !w.local);
    data.runtime = { ...data.runtime!, hostLanes: false, jobs: data.runtime!.jobs.filter((job) => ingest.some((w) => w.id === job.id)) };
    mount();
    expect(await screen.findByRole('link', { name: 'Live traffic and counters' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Backups' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Task board refresh' })).toBeNull();
    expect(screen.queryByText('Unknown')).toBeNull();
    const system = ingest.filter(w => w.surface === 'system');
    const links = screen.getAllByRole('link').map(link => link.getAttribute('href'));
    for (const workflow of system) expect(links).toContain(`/health/operations/${workflow.id}`);
  });
  it('says no workflows run here, not that filters hide them, and leads to the operations that do', async () => {
    // A hosted reader returns history only for the jobs its deployment registered.
    const all = data.workflows;
    const register = (ids: string[]) => {
      data.runtime = { ...data.runtime!, hostLanes: false, onlyListedJobs: true, registeredJobs: ids,
        jobs: WORKFLOW_DEFINITIONS.filter((w) => ids.includes(w.id)).map((w) => ({ id: w.id, enabled: true, cron: w.cron, nextRun: '2026-09-10T03:30:00Z' })) };
      data.workflows = all.filter((w) => ids.includes(w.id));
    };
    register(['counters', 'beads-snapshot']);
    mount('/workflows');
    expect(await screen.findByText('No workflows run here yet.')).toBeInTheDocument();
    expect(screen.queryByText(/match these filters/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Background operations' })).toHaveAttribute('href', '/health/operations');
    cleanup();
    client.clear();
    register(['counters', 'watch-windows']);
    mount('/workflows?q=nothing-matches');
    expect(await screen.findByText('No workflows match these filters.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Background operations' })).toBeNull();
  });
  it('lists a host lane such an installation has set up, and no other', async () => {
    // A started installation with a task project saved runs its task board
    // refresh; with no offsite folder named it runs no backup.
    const listed = WORKFLOW_DEFINITIONS.filter((w) => !w.customerOnly && (!w.local || w.id === 'beads-snapshot'));
    data.runtime = { ...data.runtime!, hostLanes: false, jobs: data.runtime!.jobs.filter((job) => listed.some((w) => w.id === job.id)) };
    mount();
    expect(await screen.findByRole('link', { name: 'Task board refresh' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Backups' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Task service health' })).toBeNull();
    const system = listed.filter(w => w.surface === 'system');
    const links = screen.getAllByRole('link').map(link => link.getAttribute('href'));
    for (const workflow of system) expect(links).toContain(`/health/operations/${workflow.id}`);
  });
  it('shows site counters only on the registered customer schedule, even when paused', async () => {
    data.runtime = null;
    mount();
    expect(await screen.findByRole('link', { name: 'Live traffic and counters' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Product counters' })).toBeNull();
    cleanup();
    client.clear();
    data.runtime = { updatedAt: new Date(now).toISOString(), error: null, onlyListedJobs: true, registeredJobs: ['site-counters'],
      jobs: [{ id: 'site-counters', enabled: false, cron: '*/15 * * * *', nextRun: null }] };
    data.workflows = buildWorkflowHistory([], [], [], now, undefined, WORKFLOW_DEFINITIONS.filter(workflow => workflow.id === 'site-counters')).workflows;
    mount('/health/operations/schedule');
    expect(await screen.findByRole('link', { name: 'Product counters' })).toHaveAttribute('href', '/health/operations/site-counters');
    expect(screen.getByText('No upcoming run')).toBeVisible();
  });
  it('shows a pending save while retaining the runner-confirmed next execution', async () => {
    data.overrides = { backup: { enabled: false, cron: '0 4 * * *' } };
    mount();
    expect(await screen.findByText('Saved change pending')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Backups' })).toBeInTheDocument();
  });
  it('searches a workflow’s keywords and provider, not only its name', async () => {
    mount();
    fireEvent.change(await screen.findByLabelText('Search operations'), { target: { value: 'robots' } });
    expect(screen.getByRole('link', { name: 'Search accessibility checks' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Backups' })).toBeNull();
  });
  it.each(['/workflows', '/health/operations'])('keeps the way back to activity without controls for an empty %s schedule', async base => {
    data.runtime = { ...data.runtime!, onlyListedJobs: true, registeredJobs: [], jobs: [] };
    mount(`${base}/schedule?q=reports`);
    expect(await screen.findByRole('link', { name: 'View activity' })).toHaveAttribute('href', `${base}?q=reports`);
    expect(screen.queryByText(/^Times in /)).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
  });

  it('renders a confirmed schedule timeline with neutral future executions', async () => {
    mount('/health/operations/schedule');
    const timeline = await screen.findByLabelText('Backups: next 24 hours');
    const slots = within(timeline).getAllByRole('button');
    expect(slots).toHaveLength(24);
    expect(timeline.querySelectorAll('.bg-foreground\\/15')).toHaveLength(1);
    fireEvent.focus(within(timeline).getByRole('button', { name: 'Backups, next 12 hours' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent('1 scheduled run in this hour');
  });
  it('promises no run of a backup that the server only lists, and calls its state unknown until it is paused', async () => {
    const backup = data.runtime!.jobs.find(({ id }) => id === 'backup')!;
    backup.nextRun = null;
    data.listedOnly = ['backup'];
    mount('/health/operations/schedule');
    const timeline = await screen.findByLabelText('Backups: next 24 hours');
    expect(timeline.querySelectorAll('.bg-foreground\\/15')).toHaveLength(0);
    expect(screen.getByText('Not scheduled')).toBeVisible();
    cleanup();
    mount('/health/operations/backup');
    await screen.findByRole('region', { name: 'Run failure' });
    fireEvent.click(screen.getByText('Schedule and settings'));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit schedule' }));
    expect(screen.queryByText(/^Next runs:/)).toBeNull();
    expect(screen.getByText('This server does not run this job now, so there is no next run.')).toBeVisible();
    const summary = data.workflows.find(({ id }) => id === 'backup')!;
    const state = () => workflowState({ ...summary, latest: { ...summary.latest!, state: 'succeeded' } }, data);
    expect(state()).toBe('unknown');
    backup.enabled = false;
    expect(state()).toBe('paused');
    backup.enabled = true;
    delete data.listedOnly;
    expect(state()).toBe('succeeded');
  });
  it('leads with the saved failure and next step, keeps routine detail collapsed, and hides empty output', async () => {
    const reason = 'The model response did not match the briefing format.';
    const action = 'Choose another model or review its structured-output settings.';
    const failure: WorkflowRun = { ...trace, id: 'portfolio-brief@manual/2026-09-09T16:15:00.000Z', workflowId: 'portfolio-brief', steps: [
      { ...trace.steps![1]!, id: 'portfolio-brief', summary: reason, output: { version: 1, metrics: [], fields: [
        { key: 'reason', label: 'Reason', value: reason }, { key: 'nextAction', label: 'Next step', value: action },
      ], items: [], totalItems: 0, truncated: false } },
    ] };
    data = { ...data, runtimeFresh: false, ...buildWorkflowHistory([], [failure], [], now, failure.id) };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...data, selectedRun: failure }))));
    mount(`/health/operations/portfolio-brief?run=${encodeURIComponent(failure.id)}`);
    const lead = await screen.findByRole('region', { name: 'Run failure' });
    expect(within(lead).getByText(reason)).toBeVisible();
    expect(within(lead).getByText(action)).toBeVisible();
    expect(screen.getAllByText(reason)).toHaveLength(1);
    const execution = screen.getByText('Run details').closest('details')!;
    expect(screen.queryByText('Schedule and settings')).toBeNull();
    expect(execution).not.toHaveAttribute('open');
    expect(screen.getByText('Steps')).not.toBeVisible();
    expect(screen.queryByText('No output was recorded for this run.')).toBeNull();
    fireEvent.click(screen.getByText('Run details'));
    expect(screen.getByText('Steps')).toBeVisible();
    expect(screen.getAllByText(reason)).toHaveLength(1);
  });
  it.each(['failed', 'succeeded'] as const)('keeps actual %s inputs and output inside the selected execution stage', async state => {
    const run: WorkflowRun = { ...trace, state, steps: [{ ...trace.steps![1]!, state,
      diagnostics: { input: { text: '{"asset":"example.com"}', truncated: false, redacted: false },
        output: { text: '{"written":2}', truncated: false, redacted: false } },
    }] };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...data, selectedRun: run }))));
    mount(`/health/operations/counters?run=${encodeURIComponent(run.id)}`);
    await screen.findByText('Steps');
    expect(screen.queryByText('Run diagnostics')).toBeNull();
    if (state === 'failed') fireEvent.click(screen.getByText('Run details'));
    fireEvent.click(screen.getByRole('button', { name: /Refresh Google signals/ }));
    const stage = screen.getByRole('complementary', { name: 'Step details' });
    expect(within(stage).getAllByText('Inputs', { exact: true })).toHaveLength(1);
    expect(within(stage).getAllByText('Output', { exact: true })).toHaveLength(1);
    expect(within(stage).getByText('{"written":2}')).not.toBeVisible();
    fireEvent.click(within(stage).getByText('Output', { exact: true }));
    expect(within(stage).getByText('{"written":2}')).toBeVisible();
  });
  it('shows retained failure guidance without inventing a missing stage', async () => {
    const run: WorkflowRun = { ...trace, id: `portfolio-brief@${trace.startedAt}`, workflowId: 'portfolio-brief', steps: null,
      failure: { summary: 'The model server refused access.', action: 'Review the API token and model permissions in Integrations, then retry.' } };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...data, selectedRun: run }))));
    mount(`/health/operations/portfolio-brief?run=${encodeURIComponent(run.id)}`);
    const lead = await screen.findByRole('region', { name: 'Run failure' });
    expect(within(lead).getByRole('heading')).toHaveTextContent('Briefing generation failed');
    expect(within(lead).getByText(run.failure!.summary)).toBeVisible();
    expect(within(lead).getByText(run.failure!.action!)).toBeVisible();
    expect(within(lead).queryByText('Refresh portfolio briefing')).toBeNull();
  });
  it('shows a recorded backup failure reason that names no next step', async () => {
    const run: WorkflowRun = { ...trace, id: `backup@${trace.startedAt}`, workflowId: 'backup', steps: null,
      failure: { summary: 'Cloudflare database backup · Review D1 export permission · HTTP 403 · Code 10000' } };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...data, selectedRun: run }))));
    mount(`/health/operations/backup?run=${encodeURIComponent(run.id)}`);
    const lead = await screen.findByRole('region', { name: 'Run failure' });
    expect(within(lead).getByText(run.failure!.summary)).toBeVisible();
    expect(within(lead).queryByText('Next step')).toBeNull();
  });
  it('does not infer a reason or remedy from an unknown legacy failure', async () => {
    const run: WorkflowRun = { ...trace, id: `portfolio-brief@${trace.startedAt}`, workflowId: 'portfolio-brief', steps: null };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...data, selectedRun: run }))));
    mount(`/health/operations/portfolio-brief?run=${encodeURIComponent(run.id)}`);
    const lead = await screen.findByRole('region', { name: 'Run failure' });
    expect(within(lead).getByText('No failure reason was recorded for this run.')).toBeVisible();
    expect(within(lead).queryByText('Next step')).toBeNull();
  });
  it('preserves earlier attempt reasons and remaining output when the latest failure is summarized', async () => {
    const oldReason = 'The first model request timed out.';
    const latestReason = 'The model response did not match the briefing format.';
    const failedStep = { ...trace.steps![1]!, id: 'portfolio-brief', summary: latestReason, attempt: 2,
      output: { version: 1 as const, metrics: [], fields: [
        { key: 'reason', label: 'Reason', value: latestReason }, { key: 'nextAction', label: 'Next step', value: 'Check the model settings.' },
        { key: 'attempts', label: 'Attempts made', value: 2 },
      ], items: [], totalItems: 0, truncated: false } };
    const run = { ...trace, workflowId: 'portfolio-brief', steps: [{ ...failedStep, attempt: 1, summary: oldReason, output: undefined }, failedStep] };
    const { container } = render(<WorkflowStages definition={WORKFLOW_DEFINITIONS.find(job => job.id === 'portfolio-brief')!} run={run} summarizedFailure={{ id: 'portfolio-brief', attempt: 2 }} />);
    expect(screen.getByText(oldReason)).toBeVisible();
    expect(screen.queryByText(latestReason)).toBeNull();
    expect(screen.queryByText('Check the model settings.')).toBeNull();
    expect(screen.getByText('Attempts made')).toBeVisible();
    expect(container.querySelector('[aria-label="Step output"]')).not.toBeNull();
  });
  it('retains backup-only output for a summarized failed attempt', () => {
    const backup = backupEvidenceFromReport({ startedAt: trace.startedAt, finishedAt: trace.finishedAt,
      backupSet: { path: '/example/backups', complete: false }, context: 'host', stages: { publication: { status: 'failed' }, offsite: { status: 'not_configured' } } });
    expect(backup).not.toBeNull();
    const run: WorkflowRun = { ...trace, workflowId: 'backup', steps: [{ ...trace.steps![1]!, id: 'execute', output: {
      version: 1, metrics: [], fields: [], items: [], totalItems: 0, truncated: false, backup: backup!,
    } }] };
    render(<WorkflowStages definition={WORKFLOW_DEFINITIONS.find(job => job.id === 'backup')!} run={run} summarizedFailure={{ id: 'execute', attempt: 1 }} />);
    expect(screen.getByText('Captured data')).toBeVisible();
    expect(screen.getByText('Captured data').closest('details')).toHaveTextContent('/example/backups');
  });
  it('opens a failed step with real evidence and retains the requested run', async () => {
    mount(`/health/operations/counters?run=${encodeURIComponent(trace.id)}`);
    expect(await screen.findByRole('region', { name: 'Run failure' })).toHaveTextContent('One collection failed.');
    fireEvent.click(screen.getByText('Run details', { exact: true }));
    const details = await screen.findByRole('complementary', { name: 'Step details' });
    expect(within(details).getByRole('heading', { level: 3 })).toHaveTextContent('Refresh Google signals');
    expect(within(details).queryByText('One collection failed.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Load collection settings/ }));
    expect(within(details).getByRole('heading', { level: 3 })).toHaveTextContent('Load collection settings');
    // A collection's schedule has one editor, in Settings → Data collection:
    // this page keeps the runner's view and links there.
    fireEvent.click(screen.getByText('Schedule and settings', { exact: true }));
    expect(screen.getByRole('link', { name: 'Edit in Settings' })).toHaveAttribute('href', '/settings/data-collection');
    expect(screen.queryByRole('button', { name: 'Edit schedule' })).toBeNull();
    expect(screen.queryByRole('form', { name: 'Live traffic and counters schedule' })).toBeNull();
  });
  it.each(['current hosted', 'legacy'] as const)('retains a requested %s run with no definition version', async (kind) => {
    const run: WorkflowRun = { ...trace, definitionVersion: null,
      ...(kind === 'legacy' ? { id: 'legacy-counters', startedAt: '2026-08-01T16:15:00.000Z',
        finishedAt: '2026-08-01T16:15:00.500Z', steps: null } : {}),
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...data, selectedRun: run }))));
    mount(`/health/operations/counters?run=${encodeURIComponent(run.id)}`);
    const picker = await screen.findByRole('combobox', { name: 'Run' });
    expect(picker).toHaveValue(run.id);
    const option = within(picker).getByRole('option', { selected: true });
    expect(option).toHaveTextContent(formatNextRun(run.startedAt));
    expect(option).toHaveAttribute('title', utcRunReference(run.startedAt));
  });
  it('distinguishes and selects runs with the same minute or exact start time', async () => {
    const runs: WorkflowRun[] = ['100', '900', '900'].map((milliseconds, index) => ({ ...trace,
      id: `counters-same-minute-${index}`, state: 'succeeded', steps: [], trigger: { kind: 'manual' },
      startedAt: `2026-09-09T16:24:10.${milliseconds}Z`, finishedAt: '2026-09-09T16:24:12.000Z',
    }));
    data = { ...data, ...buildWorkflowHistory([], runs, [], now) };
    mount(`/health/operations/counters?run=${encodeURIComponent(runs[0]!.id)}`);
    const picker = await screen.findByRole('combobox', { name: 'Run' });
    const options = within(picker).getAllByRole('option');
    expect(new Set(options.map(option => option.textContent)).size).toBe(runs.length);
    for (const run of runs) {
      fireEvent.change(picker, { target: { value: run.id } });
      await waitFor(() => expect(picker).toHaveValue(run.id));
      expect(within(picker).getByRole('option', { selected: true })).toHaveValue(run.id);
    }
  });
  // A collection a connection feeds is changed on that connection's Manage
  // panel, so its page links there, or nowhere while none of its sources is connected.
  it("links a connection-fed collection to its source's Manage panel, and nowhere with nothing connected", async () => {
    connections.connected = ['bing-webmaster'];
    const first = mount('/health/operations/signal-dumps');
    expect(await screen.findByRole('link', { name: 'Edit in Integrations' })).toHaveAttribute('href', '/integrations?connect=bing-webmaster');
    expect(screen.queryByRole('link', { name: 'Edit in Settings' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit schedule' })).toBeNull();
    first.unmount();

    connections.connected = [];
    mount('/health/operations/signal-dumps');
    expect(await screen.findByRole('heading', { name: 'Traffic and search archives' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Edit in / })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit schedule' })).toBeNull();
  });
  it("keeps every other job's one schedule editor where the job runs", async () => {
    mount('/health/operations/backup');
    await screen.findByRole('region', { name: 'Run failure' });
    fireEvent.click(screen.getByText('Schedule and settings'));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit schedule' }));
    expect(screen.getByRole('form', { name: 'Backups schedule' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Edit in Settings' })).toBeNull();
  });
  it('marks legacy stage detail unavailable and does not manufacture green nodes', () => {
    render(<WorkflowStages definition={WORKFLOW_DEFINITIONS.find((w) => w.id === 'backup')!} run={{ ...trace, workflowId: 'backup', state: 'succeeded', steps: null }} />);
    expect(screen.queryByText(/Step details unavailable/)).toBeNull();
    expect(screen.getAllByText('Not observed')).toHaveLength(2);
    expect(screen.queryByText('Succeeded')).toBeNull();
  });
  it('keeps an unavailable deep-linked run distinct from the latest run', async () => {
    mount('/health/operations/backup?run=not-retained');
    expect(await screen.findByText(/no longer in the history/)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Run' })).toHaveValue('not-retained');
  });
  it('shows an uncertain hosted attempt as Unknown in the run picker', async () => {
    const summary = data.workflows.find((workflow) => workflow.id === 'counters')!;
    summary.runs[0] = { ...summary.runs[0]!, state: 'unknown' };
    mount('/health/operations/counters');
    expect(await screen.findByRole('option', { name: / · Unknown$/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: / · Skipped$/ })).toBeNull();
  });
  it('keeps navigation while a new run loads without displaying the previous run evidence', async () => {
    const nextRun = { ...trace, id: 'counters@2026-09-09T16:00:00.000Z', startedAt: '2026-09-09T16:00:00.000Z', steps: null };
    data.workflows.find((w) => w.id === 'counters')!.runs.push(nextRun);
    let release: (response: Response) => void = () => {};
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const requested = new URL(url, 'http://localhost').searchParams.get('run');
      if (requested === nextRun.id) return new Promise<Response>((resolve) => { release = resolve; });
      return new Response(JSON.stringify({ ...data, selectedRun: trace }));
    }));
    mount(`/health/operations/counters?run=${encodeURIComponent(trace.id)}`);
    expect(await screen.findByText('One collection failed.')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Run' }), { target: { value: nextRun.id } });
    expect(await screen.findByText('Loading run…')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit in Settings' })).toBeInTheDocument();
    expect(screen.queryByText('One collection failed.')).toBeNull();
    release(new Response(JSON.stringify({ ...data, selectedRun: nextRun })));
    await waitFor(() => expect(screen.queryByText('Loading run…')).toBeNull());
    expect(screen.getAllByText('Not observed').length).toBeGreaterThan(0);
  });
});

describe('workflow history evidence', () => {
  it('counts a busy local week beyond the rich trace tail byte limit', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'workflow-busy-'));
    try {
      await mkdir(path.join(dir, '.local/logs'), { recursive: true });
      const failedAt = new Date(now - 5 * 86_400_000).toISOString();
      const old = { ...records[0], at: failedAt, outcome: 'failed' };
      const busy = Array.from({ length: 40_000 }, (_, i) => JSON.stringify({ ...records[0],
        at: new Date(now - i * 1000).toISOString(), outcome: 'ran', padding: 'x'.repeat(240) }));
      const text = [JSON.stringify(old), ...busy].join('\n') + '\n';
      expect(Buffer.byteLength(text)).toBeGreaterThan(12 * 1024 * 1024);
      await writeFile(path.join(dir, '.local/logs/job-runs.jsonl'), text);
      const view = await createWorkflowHistoryReader(dir)(now);
      const own = view.workflows.find(workflow => workflow.id === 'counters')!;
      expect(view.historyAvailable).toBe(true);
      expect(own.runs).toHaveLength(30);
      expect(own.dailyHistory!.buckets.reduce((sum, bucket) => sum + bucket.succeeded + bucket.failed, 0)).toBe(40_001);
      expect(own.dailyHistory!.buckets.find(bucket => bucket.at.startsWith(failedAt.slice(0, 10)))).toMatchObject({ failed: 1, runId: `counters@${failedAt}` });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('joins step failures to the correct original dispatch identity, preserving legacy absence', () => {
    const result = buildWorkflowHistory(records, [trace], [], now, trace.id);
    expect(result.workflows.find((w) => w.id === 'counters')?.latest?.state).toBe('failed');
    expect(result.workflows.find((w) => w.id === 'backup')?.latest?.steps).toBeNull();
    expect(result.selectedRun?.steps?.[1]?.state).toBe('failed');
    expect(result.workflows.find((w) => w.id === 'counters')?.history.at(-1)?.failed).toBe(1);
  });
  it('rejects malformed, future and unknown records instead of turning them green', () => {
    const result = buildWorkflowHistory([{ ...records[0], outcome: 'unknown' }, { ...records[0], at: '2027-01-01' }, { ...records[0], ms: -1 }, { ...records[0], job: 'not-a-workflow' }], [], [], now);
    expect(result.workflows.every((w) => w.latest === null)).toBe(true);
  });
  it('keeps the retained verdict when rich steps expire and suppresses completed active snapshots', () => {
    const result = buildWorkflowHistory([{ ...records[0], workflowState: 'failed' }], [], [{ ...trace, state: 'running', finishedAt: undefined }], now, trace.id);
    expect(result.selectedRun?.state).toBe('failed');
    expect(result.selectedRun?.steps).toBeNull();
    expect(result.workflows.find((w) => w.id === 'counters')?.active).toBeNull();
    const skipped = buildWorkflowHistory([{ ...records[0], workflowState: 'skipped' }], [], [], now, trace.id);
    expect(skipped.selectedRun?.state).toBe('skipped');
  });
  it('retains observed failures when the coarse ledger append is missing', () => {
    const result = buildWorkflowHistory([], [trace], [], now, trace.id);
    expect(result.workflows.find((w) => w.id === 'counters')?.latest?.state).toBe('failed');
    expect(result.selectedRun?.id).toBe(trace.id);
  });
  it('drops malformed output without losing valid step and failure evidence', () => {
    const unsafe = { ...trace, rawResponse: 'private response', steps: trace.steps!.map((step) => ({ ...step, rawResponse: 'private response', output: { version: 1, metrics: [], fields: [], items: [], totalItems: 0, truncated: false, rawResponse: 'private response' } })) };
    const result = buildWorkflowHistory(records, [unsafe], [], now, trace.id);
    expect(result.selectedRun?.state).toBe('failed');
    expect(result.selectedRun?.steps?.[1]?.state).toBe('failed');
    expect(result.selectedRun?.steps?.[0]?.output).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('private response');
  });
  it('distinguishes a confirmed pause, a never-run job and missing evidence', () => {
    const summary = data.workflows.find((w) => w.id === 'freshness')!;
    expect(workflowState(summary, data)).toBe('never');
    data.runtime!.jobs.find((w) => w.id === 'freshness')!.enabled = false;
    expect(workflowState(summary, data)).toBe('paused');
    expect(workflowState(summary, { ...data, historyAvailable: false })).toBe('unknown');
  });
  it('does not revive an active run from an earlier runner process', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'workflow-reader-'));
    try {
      await mkdir(path.join(dir, '.local/logs'), { recursive: true });
      await writeFile(path.join(dir, '.local/logs/job-runs.jsonl'), '');
      await writeFile(path.join(dir, '.local/workflow-active.json'), JSON.stringify({ sessionId: 'old-runner', updatedAt: new Date(now).toISOString(), runs: [{ ...trace, state: 'running', finishedAt: undefined }] }));
      const read = createWorkflowHistoryReader(dir);
      expect((await read(now, undefined, 'new-runner')).workflows.every((w) => !w.active)).toBe(true);
      expect((await read(now, undefined, 'old-runner')).workflows.find((w) => w.id === 'counters')?.active?.state).toBe('running');
      expect((await read(now + 45_000, undefined, 'old-runner')).workflows.every((w) => !w.active)).toBe(true);
      expect((await read(now + 45_000, undefined, 'old-runner')).observationsFresh).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  // The connect panel's Start collecting runs the pull job's Bing step inside
  // the ingest, which records it in job_runs marked manual; this is that
  // record as GET /api/job-runs?trigger=manual answers it.
  const pressed = { job: 'cron 30 2 * * *', startedAt: '2026-09-09T15:00:00.000Z', finishedAt: '2026-09-09T15:00:02.000Z', outcome: 'ran' };
  it("lists a Start collecting press once in its job's run history, marked manual, beside the scheduler's runs", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'workflow-reader-'));
    try {
      await mkdir(path.join(dir, '.local/logs'), { recursive: true });
      await writeFile(path.join(dir, '.local/logs/job-runs.jsonl'), `${JSON.stringify({ job: 'cron 30 2 * * *', at: '2026-09-09T02:30:00.000Z', outcome: 'ran', ms: 900 })}\n`);
      const read = createWorkflowHistoryReader(dir, async () => [pressed]);
      const pull = (await read(now)).workflows.find((w) => w.id === 'pull')!;
      expect(pull.runs.map((run) => [run.startedAt, run.state, run.trigger?.kind ?? 'schedule'])).toEqual([
        ['2026-09-09T15:00:00.000Z', 'succeeded', 'manual'],
        ['2026-09-09T02:30:00.000Z', 'succeeded', 'schedule'],
      ]);
      expect(pull.latest?.trigger).toEqual({ kind: 'manual' });
      expect(pull.latest?.finishedAt).toBe('2026-09-09T15:00:02.000Z');
      // A read that fails leaves the runner's own history exactly as it was.
      const failing = createWorkflowHistoryReader(dir, async () => { throw new Error('door down'); });
      expect((await failing(now)).workflows.find((w) => w.id === 'pull')!.runs.map((run) => run.trigger)).toEqual([undefined]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('merges complete manual calendar counts independently of the 200-detail cap and keeps unavailable coverage unknown', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'workflow-manual-counts-'));
    try {
      await mkdir(path.join(dir, '.local/logs'), { recursive: true });
      await writeFile(path.join(dir, '.local/logs/job-runs.jsonl'), '');
      const at = new Date(now - 5 * 86_400_000).toISOString();
      const manual = { runs: Array.from({ length: 200 }, (_, index) => ({ ...pressed, startedAt: new Date(Date.parse(pressed.startedAt) - index * 1_000).toISOString(), finishedAt: new Date(Date.parse(pressed.finishedAt) - index * 1_000).toISOString() })), dailyHistory: { timeZone: 'UTC',
        from: new Date(now - 30 * 86_400_000).toISOString(), through: new Date(now).toISOString(),
        buckets: [{ job: pressed.job, at: at.slice(0, 10) + 'T00:00:00.000Z', succeeded: 47, failed: 1, skipped: 0, firstRunAt: at, runAt: at }] } };
      const read = createWorkflowHistoryReader(dir, async () => manual);
      const view = await read(now);
      const own = view.workflows.find(workflow => workflow.id === 'pull')!;
      const day = own.dailyHistory!.buckets.find(bucket => bucket.at.startsWith(at.slice(0, 10)));
      expect(day).toMatchObject({ succeeded: 47, failed: 1, runId: `pull@manual/${at}` });
      expect(own.runs).toHaveLength(30);
      const cappedLegacy = await createWorkflowHistoryReader(dir, async () => manual.runs)(now);
      expect(cappedLegacy.workflows[0]!.dailyHistory!.from).toBe(cappedLegacy.workflows[0]!.dailyHistory!.through);
      const unavailable = await createWorkflowHistoryReader(dir, async () => { throw new Error('fixture unavailable'); })(now);
      expect(unavailable.workflows[0]!.dailyHistory!.from).toBe(unavailable.workflows[0]!.dailyHistory!.through);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('merges a manual firing recorded locally and remotely once while retaining its trace', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'workflow-manual-dedup-'));
    try {
      await mkdir(path.join(dir, '.local/logs'), { recursive: true });
      const runId = `pull@manual/${pressed.startedAt}`;
      const rich = { ...trace, id: runId, workflowId: 'pull', startedAt: pressed.startedAt, finishedAt: pressed.finishedAt,
        state: 'succeeded', trigger: { kind: 'manual' }, steps: [{ id: 'bing', attempt: 1, startedAt: pressed.startedAt, finishedAt: pressed.finishedAt, state: 'succeeded', summary: 'Synthetic report collected.' }] };
      await writeFile(path.join(dir, '.local/logs/job-runs.jsonl'), JSON.stringify({ job: pressed.job, at: pressed.startedAt, ms: 2_000, outcome: 'ran', trigger: 'manual' }) + '\n');
      await writeFile(path.join(dir, '.local/logs/workflow-runs.jsonl'), JSON.stringify(rich) + '\n');
      const manual = { runs: [pressed], dailyHistory: { timeZone: 'UTC', from: pressed.startedAt.slice(0, 10) + 'T00:00:00.000Z', through: new Date(now).toISOString(),
        buckets: [{ job: pressed.job, at: pressed.startedAt.slice(0, 10) + 'T00:00:00.000Z', succeeded: 1, failed: 0, skipped: 0, firstRunAt: pressed.startedAt, runAt: pressed.startedAt }] } };
      const view = await createWorkflowHistoryReader(dir, async () => manual)(now, runId);
      const own = view.workflows.find(workflow => workflow.id === 'pull')!;
      expect(own.runs).toHaveLength(1);
      expect(own.runs[0]).toMatchObject({ id: runId, trigger: { kind: 'manual' } });
      expect(own.dailyHistory!.buckets.reduce((sum, bucket) => sum + bucket.succeeded + bucket.failed + bucket.skipped, 0)).toBe(1);
      expect(view.selectedRun?.steps).toEqual(rich.steps);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('reads the manual runs through the operator door, and any other answer as none', async () => {
    const request = vi.fn(async () => ({ status: 200, body: { runs: [pressed] } }));
    expect(await readManualRuns(request)).toEqual([pressed]);
    expect(request).toHaveBeenCalledWith('api/job-runs', expect.objectContaining({ params: { trigger: 'manual', history: 'days' } }));
    await expect(readManualRuns(async () => ({ status: 401, body: { error: 'unauthorized' } }))).rejects.toThrow('unavailable');
    // A malformed or impossible record is dropped rather than drawn.
    expect(manualRecords([{ ...pressed, finishedAt: '2026-09-09T14:00:00.000Z' }, { job: 7 }, null])).toEqual([]);
  });
  it('marks a manual run on its row and in the run picker', async () => {
    data = { ...data, ...buildWorkflowHistory([...records, { job: pressed.job, at: '2026-09-09T02:30:00.000Z', outcome: 'ran', ms: 900 }, ...manualRecords([pressed])], [trace], [], now) };
    mount('/health/operations/pull');
    const recent = await screen.findByRole('group', { name: 'Recent runs' });
    expect(recent).not.toHaveAttribute('open');
    fireEvent.click(recent.querySelector('summary')!);
    expect(recent).toHaveAttribute('open');
    expect(within(recent).getByText('Manual')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /· Manual$/ })).toBeInTheDocument();
  });
});

it('shows notification events separately from recovery timing and keeps event run context', async () => {
  const at = '2026-09-09T16:24:00.000Z';
  const run: WorkflowRun = { id: `notifications@${at}`, workflowId: 'notifications', definitionVersion: 2,
    startedAt: at, finishedAt: at, state: 'succeeded', trigger: { kind: 'event' }, steps: [] };
  data = { ...data, ...buildWorkflowHistory([], [run], [], now) };
  mount(`/workflows/notifications?run=${encodeURIComponent(run.id)}`);
  expect(await screen.findByRole('heading', { name: 'Operator notifications' })).toBeVisible();
  expect(await screen.findByText('Recovery check · Local time')).toBeVisible();
  expect(screen.getByText('On new alerts')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Edit schedule' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Manage delivery' }));
  expect(screen.getByText('Recovery frequency')).toBeVisible();
});

describe('run a scheduled job from its detail page', () => {
  it.each([
    ['portfolio-brief', 'Portfolio briefing', /Remote providers may charge/],
    ['dataforseo', 'Search rankings and backlinks', /paid search data/],
  ])('discloses %s spending before running and preserves skipped outcomes', async (id, label, notice) => {
    data.runtime!.manualJobs = [id];
    replyToRun(async () => new Response(JSON.stringify({ job: id, outcome: 'skipped' })));
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    mount(`/health/operations/${id}`);
    const run = await screen.findByRole('button', { name: `Run ${label} now` });
    expect(run).toHaveAccessibleDescription(notice);
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    fireEvent.click(run);
    expect(await screen.findByText('The job was skipped. Check its latest run.')).toBeVisible();
    if (id === 'portfolio-brief') expect(invalidate).toHaveBeenCalledWith({ queryKey: ['portfolio-brief'] });
  });

  function enable() { data.runtime!.manualJobs = ['panel-refresh', 'panel-review', 'beads-snapshot']; }
  function replyToRun(reply: () => Promise<Response>) {
    const read = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) => init?.method === 'POST' ? reply() : read(url, init));
  }
  it('runs only the displayed job once, keeps a pending state and refreshes history after completion', async () => {
    enable();
    let finish!: (response: Response) => void;
    replyToRun(() => new Promise(resolve => { finish = resolve; }));
    mount('/health/operations/panel-refresh');
    const run = await screen.findByRole('button', { name: 'Run Local research summaries now' });
    fireEvent.click(run);
    await screen.findByText('Running…');
    expect(run).toBeDisabled();
    fireEvent.click(run);
    const calls = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(['/api/workflows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'panel-refresh' }) }]);
    finish(new Response(JSON.stringify({ job: 'panel-refresh', outcome: 'ran' })));
    expect(await screen.findByText('Run completed.')).toBeVisible();
    expect(run).toBeEnabled();
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method !== 'POST').length).toBeGreaterThan(1);
  });
  it('follows the accepted archive run and shows the failed report without opening a stage', async () => {
    const id = 'signal-dumps';
    const startedAt = '2026-09-09T16:24:00.000Z';
    const running: WorkflowRun = { id: `${id}@manual/${startedAt}`, workflowId: id, definitionVersion: 1, startedAt,
      state: 'running', trigger: { kind: 'manual' }, steps: [] };
    let observed: WorkflowRun | null = null;
    data.runtime!.manualJobs = [id];
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ id, background: true });
        observed = running;
        return Response.json({ job: id, outcome: 'running', runId: running.id }, { status: 202 });
      }
      const selected = new URL(String(url), 'http://localhost').searchParams.get('run');
      return Response.json({ ...data, ...buildWorkflowHistory(records, observed?.finishedAt ? [observed] : [],
        observed?.state === 'running' ? [observed] : [], now, selected ?? undefined) });
    });
    mount('/health/operations/signal-dumps');
    const button = await screen.findByRole('button', { name: 'Run Traffic and search archives now' });
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Run' })).toHaveValue(running.id));
    expect(button).toBeDisabled();
    const finishedAt = '2026-09-09T16:24:58.000Z';
    observed = { ...running, finishedAt, state: 'failed', steps: [{
      id: 'archives', attempt: 1, startedAt, finishedAt, state: 'failed', summary: '1 collection failed.',
      output: captureWorkflowOutput({ failed: 1, outcomes: [{ asset: 'northwind.example', integration: 'gsc',
        report: 'search-appearance-pages', reportDate: '2026-09-08', status: 'error', errorCode: 'request_timeout' }] }),
    }] };
    await client.invalidateQueries({ queryKey: ['workflows'] });
    const failures = await screen.findByRole('list', { name: 'Failed archive reports' });
    expect(within(failures).getByRole('listitem')).toHaveTextContent(/northwind\.example.*2026-09-08.*timed out/);
    expect(screen.getByRole('combobox', { name: 'Run' })).toHaveValue(running.id);
    expect(button).toBeEnabled();
  });
  it.each([
    ['job_busy', 409, 'This job is already running.'],
    ['job_paused', 409, 'Resume the schedule before running this job.'],
    ['runner_unavailable', 503, 'The runner is unavailable. Check system health.'],
    ['local_job_failed', 500, 'The job failed. Check its latest run.'],
  ])('shows a useful %s response without exposing server text', async (error, status, message) => {
    enable();
    replyToRun(async () => new Response(JSON.stringify({ error, detail: 'PRIVATE-SENTINEL' }), { status }));
    mount('/workflows/panel-review');
    fireEvent.click(await screen.findByRole('button', { name: 'Run Search review tasks now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByText('PRIVATE-SENTINEL')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run Search review tasks now' })).toBeEnabled());
  });
  it('says a requested run starts after the jobs already running', async () => {
    enable();
    replyToRun(async () => Response.json({ job: 'panel-refresh', outcome: 'waiting' }, { status: 202 }));
    mount('/health/operations/panel-refresh');
    const run = await screen.findByRole('button', { name: 'Run Local research summaries now' });
    fireEvent.click(run);
    expect(await screen.findByText('Starts after the jobs already running.')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('disables a paused job and explains how to make it available', async () => {
    enable(); data.runtime!.jobs.find(job => job.id === 'panel-refresh')!.enabled = false;
    mount('/health/operations/panel-refresh');
    expect(await screen.findByRole('button', { name: 'Run Local research summaries now' })).toBeDisabled();
    expect(screen.getByText('Resume the schedule to run now.')).toBeVisible();
  });
  it('disables a job when the runner is stale', async () => {
    enable(); data.runtimeFresh = false;
    mount('/health/operations/panel-refresh');
    expect(await screen.findByRole('button', { name: 'Run Local research summaries now' })).toBeDisabled();
    expect(screen.getByText('Check system health before running.')).toBeVisible();
  });
  it('explains when a manual run is unavailable on this installation', async () => {
    mount('/health/operations/panel-refresh');
    await screen.findByRole('heading', { name: 'Local research summaries' });
    expect(await screen.findByRole('button', { name: /Run .* now/ })).toBeDisabled();
    expect(screen.getByText('Run now is unavailable on this installation.')).toBeVisible();
  });
  it('runs backups when the runner advertises support', async () => {
    enable(); data.runtime!.manualJobs = [...data.runtime!.manualJobs!, 'backup'];
    replyToRun(async () => new Response(JSON.stringify({ job: 'backup', outcome: 'ran' })));
    mount('/health/operations/backup');
    fireEvent.click(await screen.findByRole('button', { name: 'Run Backups now' }));
    expect(await screen.findByText('Run completed.')).toBeVisible();
  });
});

it('defaults the schedule to the next run and preserves explicit address options', async () => {
  mount('/health/operations/schedule?q=backup&view=flat');
  await screen.findByRole('link', { name: 'Backups' });
  expect(screen.getByRole('combobox', { name: 'Sort operations' })).toHaveValue('next');
  expect(screen.getByRole('tab', { name: 'Schedule' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('combobox', { name: 'Group operations' })).toHaveValue('flat');
  expect(screen.queryByRole('link', { name: 'Live traffic and counters' })).toBeNull();
});
