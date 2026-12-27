import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANALYSIS_RUNBOOKS } from '@shared/analysis-runbooks';
import type { AnalysisRun, AnalysisWaiting, AnalysisWorkflow } from '@shared/analysis-workflows';
import { createAppRelease } from '@/lib/app-release';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import WorkflowsRoute from '@/routes/WorkflowsRoute';
import { ANALYSIS_QUERY } from '@/routes/workflows/analysis-workflow-links';
import { wallMoneyResponse } from './critical-response-fixtures';
import { deferred } from './deferred';

const WORKFLOW = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const ASSET = 'meadow.example';
const OTHER_ASSET = 'grove.example';
const DATE = '2026-11-15T23:00:00Z';
const PATH = '/api/analysis-workflows';
const ZERO_MONEY = { revenue: 0, cost: 0, net: 0, currency: 'USD' };
const assetMoney = { booked: ZERO_MONEY, forecast: ZERO_MONEY, netPeriod: '2026-11', netByMonth: [], netByMonthCurrency: null, netByMonthProvisionalFrom: null };
const legacy = { generatedAt: DATE, runtimeFresh: false, observationsFresh: false, historyAvailable: true, overrides: null, runtime: null, workflows: [], selectedRun: null };
const runtimes: ReturnType<typeof createBrowserRuntime>[] = [];

const WAITING: AnalysisWaiting = { workflowId: WORKFLOW, retryOf: null, requestedAt: DATE, reason: 'kept-for-checks', month: '2026-11',
  nextMonthAt: '2026-12-01T00:00:00.000Z', extra: { cents: 525, answer: null } };

/** `waiting`: a new run waits for agent work until an owner allows an extra. */
function fixture(prepared = false, loseFirstStartResponse = false, waiting: AnalysisWaiting | null = null) {
  let asked = false;
  let workflow: AnalysisWorkflow | null = prepared ? {
    id: WORKFLOW, template: 'weekly-search-review', name: 'My search review', assetIds: [ASSET], enabled: true, version: 1,
    trigger: { kind: 'manual' }, createdAt: DATE, updatedAt: DATE,
  } : null;
  let run: AnalysisRun | null = null;
  let nextRunRead: { started: (signal: AbortSignal | null | undefined) => void; release: Promise<void> } | undefined;
  let nextReconciliation: { started: () => void; release: Promise<void> } | undefined;
  const traffic: { path: string; method: string; key: string | null | undefined; body: unknown }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    traffic.push({ path, method, key: init?.headers && new Headers(init.headers).get('Idempotency-Key'), body });
    if (path === '/api/wall') return Response.json(wallMoneyResponse({ osTimeZone: 'Etc/UTC', assets: [
      { id: ASSET, displayName: 'Meadow', status: 'live', ...assetMoney },
      { id: OTHER_ASSET, displayName: 'Grove', status: 'live', ...assetMoney },
      ...Array.from({ length: 8 }, (_, i) => ({ id: `extra-${i}.example`, displayName: `Extra ${i}`, status: 'live', ...assetMoney })),
      { id: 'retired.example', displayName: 'Retired', status: 'retired', ...assetMoney },
    ] }));
    if (path === '/api/workflows') return Response.json(legacy);
    if (path === PATH && method === 'GET') return Response.json({ workflows: workflow ? [workflow] : [],
      waiting: asked && waiting ? [waiting] : [], runbooks: ANALYSIS_RUNBOOKS });
    if (path === PATH && method === 'POST') {
      workflow = { ...body, id: WORKFLOW, enabled: true, version: 1, createdAt: DATE, updatedAt: DATE };
      return Response.json({ workflow }, { status: 201 });
    }
    if (path === `${PATH}/${WORKFLOW}` && workflow) return Response.json({ workflow, runs: run ? [run] : [], waiting: asked && waiting ? [waiting] : [] });
    if (path === `${PATH}/${WORKFLOW}/runs` && method === 'POST' && waiting) {
      asked = true;
      return Response.json({ waiting }, { status: 202 });
    }
    if (path === `${PATH}/${WORKFLOW}/extra` && method === 'POST' && waiting && body.answer === 'declined') {
      waiting = { ...waiting, extra: { cents: body.cents, answer: body.answer } };
      return Response.json({ waiting });
    }
    if (path === `${PATH}/${WORKFLOW}/extra` && method === 'POST') { waiting = null; asked = false; }
    if ((path === `${PATH}/${WORKFLOW}/runs` || path === `${PATH}/${WORKFLOW}/extra`) && method === 'POST' && workflow) {
      run ??= {
        id: RUN, workflowId: WORKFLOW, source: 'manual', retryOf: null, createdAt: DATE, scheduledAt: null, completedAt: null, result: null, outcome: null,
        workflow, runbook: ANALYSIS_RUNBOOKS.find(book => book.id === workflow!.template)!,
        evidence: { asOf: DATE, coverage: [{ assetId: ASSET, source: 'Search Console', status: 'available', detail: 'Seven complete dates' }],
          citations: workflow.assetIds.map((assetId, index) => ({ id: `gsc-${index + 1}`, assetId, label: 'Search clicks', source: 'Search Console',
            observedAt: DATE, href: `/assets/${assetId}/search`, note: '', readings: [{ label: 'Clicks', value: 0 }] })) },
      };
      if (loseFirstStartResponse) {
        loseFirstStartResponse = false;
        return Response.json({ error: 'temporarily_unavailable' }, { status: 503 });
      }
      return Response.json({ run }, { status: 201 });
    }
    if (path === `${PATH}/${WORKFLOW}/runs/${RUN}` && run) {
      const response = Response.json({ run });
      const held = nextRunRead;
      if (held) {
        nextRunRead = undefined;
        held.started(init?.signal);
        await held.release;
      }
      return response;
    }
    if (path === '/api/tasks/projects' && method === 'GET') return Response.json({
      projects: [{ projectId: PROJECT, logicalKey: 'search-review', displayName: 'Search review', prefix: 'test' }],
    });
    if (path === `${PATH}/assignments` && method === 'GET') return Response.json({ projects: [
      { projectId: PROJECT, displayName: 'Search review' }, { projectId: WORKFLOW, displayName: 'Other project' },
    ] });
    if (path === `${PATH}/${WORKFLOW}/runs/${RUN}/assignment` && method === 'POST' && run) {
      const assignment = { projectId: String(body.projectId), startedAt: DATE, deliveryStartedAt: DATE, taskId: null };
      run = { ...run, assignment };
      return Response.json({ assignment }, { status: 202 });
    }
    if (path === `${PATH}/${WORKFLOW}/runs/${RUN}/assignment/reconcile` && method === 'POST' && run?.assignment) {
      const held = nextReconciliation;
      if (held) {
        nextReconciliation = undefined;
        held.started();
        await held.release;
      }
      const assignment = { ...run.assignment, taskId: 'test-example' };
      run = { ...run, assignment };
      return Response.json({ assignment });
    }
    if (path === `${PATH}/${WORKFLOW}/runs/${RUN}/complete` && method === 'POST' && run) {
      run = { ...run, result: body, completedAt: DATE, outcome: body.outcome };
      const { assignment: _assignment, ...receipt } = run;
      return Response.json({ run: receipt });
    }
    return Response.json({ error: 'not_found' }, { status: 404 });
  });
  return { fetch, traffic,
    holdNextRunRead() {
      const started = deferred<AbortSignal | null | undefined>();
      const release = deferred();
      nextRunRead = { started: started.resolve, release: release.promise };
      return { started: started.promise, release: release.resolve };
    },
    holdNextReconciliation() {
      const started = deferred();
      const release = deferred();
      nextReconciliation = { started: started.resolve, release: release.promise };
      return { started: started.promise, release: release.resolve };
    },
  };
}

function Address() {
  const { pathname, search } = useLocation();
  return <output hidden data-workflow-address>{pathname + search}</output>;
}

function mount(traffic: ReturnType<typeof fixture>, path = '/workflows', role: 'owner' | 'operator' | 'viewer' = 'operator', backupPreview?: true) {
  const member = '00000000-0000-4000-8000-000000000000';
  const runtime = createBrowserRuntime<unknown>({ mode: 'hosted', workspaceId: member, sessionId: member, principalId: member, clientGeneration: 1 }, {
    origin: location.origin, fetch: traffic.fetch, appRelease: createAppRelease(traffic.fetch, null), sendAnswer: async () => {},
  });
  runtimes.push(runtime);
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Fixture workspace', workspaceRole: role, backupPreview }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter initialEntries={[path]}>
      <Routes><Route path="/workflows/:id?" element={<WorkflowsRoute />} /><Route path="/health/operations/:id?" element={<WorkflowsRoute surface="system" />} /></Routes>
      <Address />
    </MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>);
  return { ...view, queries: runtime.queries };
}

afterEach(() => { cleanup(); for (const runtime of runtimes.splice(0)) runtime.retire(); });

describe('customer analysis workflows', () => {
  it('creates a template with selected assets and a weekly trigger, then keeps each finding’s cited asset', async () => {
    const requests = fixture(false, true);
    const { container, queries } = mount(requests);
    fireEvent.click(await screen.findByRole('button', { name: 'Create workflow' }));
    const form = screen.getByRole('form', { name: 'Create workflow' });
    expect(within(form).getByRole('button', { name: 'Save workflow' })).toBeDisabled();
    const asset = await within(form).findByRole('checkbox', { name: 'Meadow' });
    expect(within(form).queryByRole('checkbox', { name: 'Retired' })).toBeNull();
    fireEvent.click(asset);
    const search = within(form).getByRole('searchbox', { name: 'Find products' });
    fireEvent.change(search, { target: { value: 'Grove' } });
    expect(within(form).queryByRole('checkbox', { name: 'Meadow' })).toBeNull();
    expect(fireEvent.keyDown(search, { key: 'Enter' })).toBe(false);
    fireEvent.click(within(form).getByRole('checkbox', { name: 'Grove' }));
    fireEvent.change(within(form).getByRole('combobox', { name: /Template/ }), { target: { value: 'seo-ai-visibility' } });
    fireEvent.change(within(form).getByLabelText('Workflow name *'), { target: { value: 'Discovery review' } });
    fireEvent.change(within(form).getByLabelText('Trigger'), { target: { value: 'weekly' } });
    fireEvent.change(within(form).getByLabelText('Day'), { target: { value: '4' } });
    fireEvent.change(within(form).getByLabelText('Time *'), { target: { value: '15:30' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save workflow' }));
    expect(await screen.findByRole('heading', { name: 'Discovery review' })).toBeVisible();
    expect(requests.traffic.find(event => event.path === PATH && event.method === 'POST')).toMatchObject({ key: expect.any(String), body: {
      name: 'Discovery review', template: 'seo-ai-visibility', assetIds: [ASSET, OTHER_ASSET], trigger: { kind: 'weekly', weekday: 4, hour: 15, minute: 30, timeZone: 'Etc/UTC' },
    } });
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }));
    const evidence = await screen.findByRole('region', { name: 'Run evidence' });
    const starts = requests.traffic.filter(event => event.path === `${PATH}/${WORKFLOW}/runs` && event.method === 'POST');
    expect(starts.map(event => event.key)).toEqual([expect.any(String), starts[0]?.key]);
    expect(evidence).toHaveTextContent(/Clicks\s*0/u);
    expect(within(evidence).getByRole('link', { name: 'Check background operations' })).toHaveAttribute('href', '/health/operations');
    expect(container.querySelector('[data-workflow-address]')).toHaveTextContent(`/workflows?workflow=${WORKFLOW}&run=${RUN}`);
    const assignment = screen.getByRole('region', { name: 'Analysis assignment' });
    const assign = await within(assignment).findByRole('button', { name: 'Assign analysis' });
    expect(assign).toBeDisabled();
    fireEvent.change(within(assignment).getByLabelText('Task project'), { target: { value: PROJECT } });
    fireEvent.click(assign);
    const reconciliation = requests.holdNextReconciliation();
    fireEvent.click(await within(assignment).findByRole('button', { name: 'Check assignment' }));
    await reconciliation.started;
    const olderRun = requests.holdNextRunRead();
    const refetch = queries.invalidateQueries({ queryKey: [...ANALYSIS_QUERY, WORKFLOW, RUN], exact: true });
    const signal = await olderRun.started;
    try {
      reconciliation.release();
      expect(await within(assignment).findByRole('link', { name: 'View assigned task' })).toHaveAttribute('href', '/tasks/test-example?project=search-review');
      expect(signal?.aborted).toBe(true);
    } finally {
      reconciliation.release();
      olderRun.release();
      await act(() => refetch);
    }
    expect(within(assignment).getByRole('link', { name: 'View assigned task' })).toBeVisible();
    expect(requests.traffic.filter(event => event.path.endsWith('/assignment')).map(event => event.body)).toEqual([{ projectId: PROJECT }]);
    expect(requests.traffic.some(event => event.path.endsWith('/complete'))).toBe(false);
    const result = screen.getByRole('form', { name: 'Record result' });
    fireEvent.change(within(result).getByLabelText('Outcome *'), { target: { value: 'findings' } });
    fireEvent.change(within(result).getByLabelText('Summary *'), { target: { value: 'The report is ready for review.' } });
    fireEvent.change(within(result).getByLabelText('Title *'), { target: { value: 'Compare the empty first week' } });
    fireEvent.change(within(result).getByLabelText('Finding and next step *'), { target: { value: 'Check impressions for the same dates.' } });
    expect(within(result).getByRole('button', { name: 'Save result' })).toBeDisabled();
    fireEvent.click(within(result).getByRole('checkbox', { name: `Search clicks · ${ASSET}` }));
    fireEvent.click(within(result).getByRole('button', { name: 'Save result' }));
    const recorded = await screen.findByRole('region', { name: 'Recorded result' });
    expect(recorded).toHaveTextContent('Compare the empty first week');
    expect(recorded).toHaveTextContent(`Search clicks · ${ASSET}`);
    expect(recorded).not.toHaveTextContent(OTHER_ASSET);
    expect(within(assignment).getByRole('link', { name: 'View assigned task' })).toHaveAttribute('href', '/tasks/test-example?project=search-review');
    expect(requests.traffic.find(event => event.path.endsWith('/complete'))?.body).toMatchObject({ outcome: 'findings', findings: [{ citationIds: ['gsc-1'] }] });
    expect(screen.queryByRole('form', { name: 'Record result' })).toBeNull();
  });

  it('lets a viewer open a saved workflow directly without exposing management actions', async () => {
    const requests = fixture(true);
    mount(requests, `/workflows?workflow=${WORKFLOW}`, 'viewer');
    expect(await screen.findByRole('region', { name: 'Runbook steps' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Start run' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pause workflow' })).toBeNull();
    expect(requests.traffic.some(event => event.method !== 'GET')).toBe(false);
  });

  it('records insufficient evidence without treating it as a failed run', async () => {
    const requests = fixture(true);
    const { queries } = mount(requests, `/workflows?workflow=${WORKFLOW}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Start run' }));
    const result = await screen.findByRole('form', { name: 'Record result' });
    fireEvent.change(within(result).getByLabelText('Outcome *'), { target: { value: 'insufficient-evidence' } });
    fireEvent.change(within(result).getByLabelText('Summary *'), { target: { value: 'Only one complete week was saved.' } });
    const pending = requests.holdNextRunRead();
    const runKey = [...ANALYSIS_QUERY, WORKFLOW, RUN];
    const requestPath = `${PATH}/${WORKFLOW}/runs/${RUN}`;
    const refetch = queries.invalidateQueries({ queryKey: runKey, exact: true });
    const signal = await pending.started;
    try {
      fireEvent.click(within(result).getByRole('button', { name: 'Save result' }));
      await screen.findByRole('region', { name: 'Recorded result' });
      expect(signal?.aborted).toBe(true);
      await waitFor(() => {
        const writes = requests.traffic.findIndex(event => event.path === `${requestPath}/complete`);
        expect(requests.traffic.slice(writes + 1)).toContainEqual(expect.objectContaining({ path: requestPath, method: 'GET' }));
      });
    } finally {
      pending.release();
      await act(() => refetch);
    }
    expect(screen.getByRole('region', { name: 'Recorded result' })).toBeVisible();
    expect(screen.queryByRole('form', { name: 'Record result' })).toBeNull();
    expect(requests.traffic.find(event => event.path.endsWith('/complete'))?.body).toEqual({
      outcome: 'insufficient-evidence', summary: 'Only one complete week was saved.', findings: [],
    });
    expect(screen.queryByRole('button', { name: 'Retry run' })).toBeNull();
  });

  it.each([['approved', 'Allow up to $5.25'], ['declined', 'Keep waiting']] as const)('asks the owner about extra work for a run that waits (%s)', async (answer, button) => {
    const requests = fixture(true, false, WAITING);
    const { container } = mount(requests, `/workflows?workflow=${WORKFLOW}`, 'owner');
    fireEvent.click(await screen.findByRole('button', { name: 'Start run' }));
    const waiting = await screen.findByRole('region', { name: 'Run waiting to start' });
    // The request is recorded once. Pressing again could not change its answer.
    expect(screen.getByRole('button', { name: 'Start run' })).toBeDisabled();
    fireEvent.click(within(waiting).getByRole('button', { name: button }));
    if (answer === 'approved') {
      expect(await screen.findByRole('region', { name: 'Run evidence' })).toBeVisible();
      expect(container.querySelector('[data-workflow-address]')).toHaveTextContent(`/workflows?workflow=${WORKFLOW}&run=${RUN}`);
      expect(screen.queryByRole('region', { name: 'Run waiting to start' })).toBeNull();
    } else {
      await waitFor(() => expect(within(waiting).queryByRole('group')).toBeNull());
      expect(waiting).toBeVisible();
    }
    expect(requests.traffic.filter(event => event.path.endsWith('/extra')).map(event => event.body)).toEqual([
      { retryOf: null, month: WAITING.month, cents: WAITING.extra!.cents, answer }]);
  });

  it('shows an operator why a run waits, in the list too, without the owner’s question', async () => {
    const requests = fixture(true, false, WAITING);
    const { unmount } = mount(requests, `/workflows?workflow=${WORKFLOW}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Start run' }));
    const waiting = await screen.findByRole('region', { name: 'Run waiting to start' });
    expect(within(waiting).queryAllByRole('button')).toEqual([]);
    unmount();
    mount(requests);
    expect(await screen.findByRole('link', { name: 'My search review' })).toHaveAccessibleDescription(/Run waiting/u);
  });

  it.each([['/workflows', true], ['/health/operations', undefined], ['/workflows?activity=1', undefined]] as const)('keeps existing workflow operation routes outside the analysis API (%s)', async (path, preview) => {
    const requests = fixture(true);
    mount(requests, path, 'owner', preview);
    if (preview) await screen.findByRole('status');
    else await waitFor(() => expect(requests.traffic.some(event => event.path === '/api/workflows')).toBe(true));
    expect(screen.queryByRole('button', { name: 'Create workflow' })).toBeNull();
    expect(requests.traffic.some(event => event.path.startsWith(PATH))).toBe(false);
    if (preview) expect(requests.traffic.some(event => event.path === '/api/workflows')).toBe(false);
  });
});
