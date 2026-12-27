import { INTEGRATION_PROVIDERS } from '@noticeos/contract';
import { focusManager, onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '@/components/AppShell';
import { useConnections } from '@/hooks/useConnections';
import { useCreateTask } from '@/hooks/useTasks';
import { useWork } from '@/hooks/useWork';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { HomeRoute } from '@/routes/HomeRoute';
import { RETURN_STATE_PATH } from '@shared/return-state';
import { HOSTED_WALL_REFRESH_MS } from '@shared/wall';
import { assetMoneyResponse, wallMoneyResponse } from './critical-response-fixtures';
import { sentSelection } from './sent-selection';
import { item, payload, project } from './tasks-next-fixtures';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const owner = { mode: 'hosted', clientGeneration: 1, workspaceId, sessionId, principalId: '33333333-3333-4333-8333-333333333333' };
const initialTime = '2026-10-01T12:00:00.000Z';
const primary = 'first.example';
const detail = `/api/assets/${primary}`;
const health = '/api/integrations/health';
const providers = '/api/integrations/providers';
const wall = '/api/wall';
const feed = '/api/wall/feed';
const work = '/api/work';
const briefing = '/api/portfolio-brief';
const watched = [wall, work, health, providers, RETURN_STATE_PATH];
const windowMs = 11 * 60_000;
const empty = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };
const projectId = '44444444-4444-4444-8444-444444444444';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(initialTime));
  focusManager.setFocused(true);
});
afterEach(() => {
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

async function elapsed(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    await vi.dynamicImportSettled();
  });
  await act(() => vi.advanceTimersByTimeAsync(10));
}

function card(id: string, displayName: string) {
  return { id, displayName, status: 'live', openError: 0, openWarn: 0, work: null, dataSources: [],
    pulseReceivedAt: initialTime, firstReportAt: initialTime, activeUsers: empty, searchClicks: empty,
    netPeriod: '2026-10', booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 }, forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
    netByMonthCurrency: 'USD', netByMonth: [], netByMonthProvisionalFrom: null };
}

function fixture({ sites = 1, mode = 'hosted', page }: { sites?: number; mode?: 'hosted' | 'standalone'; page?: Window } = {}) {
  const denied = new Set<string>();
  const failing = new Set<string>();
  const reads: string[] = [];
  const deniedOrUnknown: { path: string; status: number }[] = [];
  let actionSaved = false;
  let answered = false;
  // A customer server answers with the tasks it saved and asks Ntasks behind
  // that answer, once a minute at most.
  const tasks = { savedAt: Date.now(), savedBeforeDecision: false, askedAt: -Infinity, ntasksUp: true };
  const savedTasks = () => {
    const capturedAt = new Date(tasks.savedAt).toISOString();
    if (Date.now() - tasks.askedAt >= 60_000) {
      tasks.askedAt = Date.now();
      if (tasks.ntasksUp) setTimeout(() => { Object.assign(tasks, { savedAt: Date.now(), savedBeforeDecision: false }); }, 2_000);
    }
    return capturedAt;
  };
  const runtime = createBrowserRuntime(mode === 'hosted' ? owner : { mode, clientGeneration: 1 }, {
    origin: location.origin,
    page,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      reads.push(path);
      if (mode === 'hosted') expect(sentSelection(input, init)).toEqual({ workspaceId, sessionId });
      if (denied.has(path)) {
        deniedOrUnknown.push({ path, status: 403 });
        return Response.json({ error: 'access_lost' }, { status: 403 });
      }
      if (failing.has(path)) return new Response(null, { status: 500 });
      const generatedAt = new Date().toISOString();
      const capturedAt = [wall, work].includes(path) ? savedTasks() : null;
      switch (path) {
        case wall: return Response.json(wallMoneyResponse({ generatedAt, osTimeZone: 'UTC', attention: [],
          assets: [card(primary, 'First portfolio asset'), ...(sites > 1 ? [card('second.example', 'Second portfolio asset')] : [])] }));
        case feed: return Response.json({ generatedAt, since: generatedAt, items: [] });
        case work: {
          const waiting = answered || tasks.savedBeforeDecision ? [] : [item({ id: 'fixture-decision', title: actionSaved ? 'Task after action' : 'Private decision before action', issueType: 'gate' })];
          return Response.json({ ...payload([project({ asset: primary, waiting, workers: [{ id: 'agent-a', model: 'example-model', closedRecent: 4, inProgress: 1 }] })]), generatedAt, capturedAt });
        }
        case health: return Response.json({ generatedAt, available: true, items: [], events: [] });
        case providers: return Response.json({ generatedAt, keyPresent: true, blockers: [], keyReason: null, providers: [{
          provider: INTEGRATION_PROVIDERS.find(entry => entry.id === 'google')!, assets: [], credential: { provider: 'google', source: 'store',
            fields: [], assetsHeld: [], missingFields: [], auth: 'oauth', keyVersion: 1,
            createdAt: initialTime, updatedAt: initialTime, lastUsedAt: null, lastOkAt: null, lastError: null,
            metadata: { account: null, scopes: [], connectedAt: initialTime, expiresAt: '2026-10-05T12:00:00.000Z', expirySource: 'flow' },
          },
        }] });
        case detail: return Response.json({ ...assetMoneyResponse(primary), generatedAt,
          view: url.searchParams.get('view'), integrations: { lanes: [], sources: [] }, metrics: [], executive: null,
          performance: { activeUsers: empty, sessions: empty, webSearchClicks: { google: empty, bing: empty },
            webSearchImpressions: { google: empty, bing: empty } },
        });
        case '/api/tasks/capabilities': return Response.json({ live: true });
        case '/api/tasks/projects': return Response.json({ projects: [{ projectId, logicalKey: 'fixture', prefix: 'fix', displayName: 'Fixture' }] });
        case '/api/tasks':
          expect(init?.method).toBe('POST');
          expect(JSON.parse(String(init?.body))).toMatchObject({ projectId, title: 'Create fixture task' });
          actionSaved = true;
          return Response.json({ id: 'fixture-created' }, { status: 201 });
        case briefing: return Response.json({ state: 'unsupported' });
        case RETURN_STATE_PATH: return Response.json({ state: { seenAt: initialTime, reminders: [] } });
        default:
          deniedOrUnknown.push({ path, status: 404 });
          return new Response(null, { status: 404 });
      }
    },
    sendAnswer: async () => {},
  });
  const wrapper = ({ children }: { children: ReactNode }) => <BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Synthetic' }}>
    <QueryClientProvider client={runtime.queries}>{children}</QueryClientProvider>
  </BrowserRuntimeProvider>;
  return { runtime, wrapper, reads, tasks, denied, failing, deniedOrUnknown, answer: () => { answered = true; }, count: (path: string) => reads.filter(read => read === path).length };
}

function FileFixtureTask() {
  const create = useCreateTask();
  return <button type="button" onClick={() => create.mutate({ project: 'fixture', title: 'Create fixture task' })}>File fixture task</button>;
}

function home(f: ReturnType<typeof fixture>, at = '/') {
  return render(<MemoryRouter initialEntries={[at]}><Routes><Route element={<AppShell />}>
    <Route index element={<><HomeRoute /><FileFixtureTask /></>} />
  </Route></Routes></MemoryRouter>, { wrapper: f.wrapper });
}

it.each([1, 2])('reads the Wall, tasks and source health again while customer Home with %i assets is visible', async sites => {
  const f = fixture({ sites });
  const ui = home(f);
  try {
    await elapsed(100);
    expect(screen.getByRole('heading', { name: 'Home' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Private decision before action' })).toBeVisible();
    expect(ui.container.querySelector('[data-app-sidebar]')).not.toBeNull();
    expect(ui.container.querySelector('[data-nav-alarm]')).toHaveAttribute('data-nav-alarm', 'warn');
    expect(ui.container.querySelector('[data-health-snapshot="saved"]')).toBeNull();
    expect(f.count(feed)).toBe(0);
    const paths = sites === 1 ? [...watched, detail] : watched;
    expect(paths.map(f.count)).toEqual(paths.map(() => 1));
    expect(f.deniedOrUnknown).toEqual([]);
    expect(f.count(detail)).toBe(sites === 1 ? 1 : 0);
    if (sites === 1) expect(ui.container.querySelector('[data-overview-numbers]')).not.toBeNull();

    expect(f.count(briefing)).toBe(0);
    const core = () => f.reads;
    const entry = core().slice();
    expect(entry.slice().sort()).toEqual([...paths, '/api/tasks/capabilities'].sort());
    await elapsed(windowMs);
    const refreshed = Math.floor(windowMs / HOSTED_WALL_REFRESH_MS);
    expect(core().slice(entry.length).sort()).toEqual([health, wall, work].flatMap(path => Array(refreshed).fill(path)));
    const visible = core().slice();
    focusManager.setFocused(false);
    await elapsed(windowMs);
    expect(core()).toEqual(visible);

    focusManager.setFocused(true);
    await elapsed(100);
    expect(core().slice(visible.length).sort()).toEqual([...paths].sort());
    expect(ui.container.querySelector('[data-health-snapshot="saved"]')).toBeNull();

    if (sites === 1) {
      fireEvent.click(screen.getByRole('button', { name: 'File fixture task' }));
      await elapsed(100);
      expect(screen.getByRole('link', { name: 'Task after action' })).toBeVisible();
      expect(screen.queryByText('Private decision before action')).toBeNull();
      expect(f.count(work)).toBe(3 + refreshed);
      expect(f.count(detail)).toBe(3);
    }
    expect(f.deniedOrUnknown).toEqual([]);
  } finally { ui.unmount(); f.runtime.retire(); }
});

describe('the next decision on a customer Home', () => {
  const decision = 'Private decision before action';
  const lead = () => document.getElementById('today-title')?.textContent;
  async function keeps(title: string, seconds: number) {
    for (let at = 10; at <= seconds; at += 10) {
      await elapsed(10_000);
      expect(lead(), `after ${at} seconds`).toBe(title);
    }
  }

  it('stays while the page is open, and on return to it', async () => {
    const f = fixture({ sites: 2 });
    const ui = home(f);
    try {
      await elapsed(100);
      expect(lead()).toBe(decision);
      await keeps(decision, 600);
      focusManager.setFocused(false);
      await elapsed(9 * 3_600_000);
      act(() => focusManager.setFocused(true));
      expect(lead()).toBe(decision);
      await elapsed(100);
      expect(lead()).toBe(decision);
      await keeps(decision, 60);
    } finally { ui.unmount(); f.runtime.retire(); }
  });

  it('shows on entry after a night away, and gives way once Ntasks has not answered the server', async () => {
    const f = fixture({ sites: 2 });
    Object.assign(f.tasks, { savedAt: Date.now() - 9 * 3_600_000, ntasksUp: false });
    let ui = home(f);
    try {
      await elapsed(100);
      expect(lead()).toBe(decision);
      // Coming straight back is no sign that Ntasks failed.
      ui.unmount();
      ui = home(f);
      await elapsed(20_000);
      expect(lead()).toBe(decision);
      await elapsed(20_000);
      expect(lead()).toBe('The last task update is out of date');
      await keeps('The last task update is out of date', 300);
      f.tasks.ntasksUp = true;
      await elapsed(100_000);
      expect(lead()).toBe(decision);
    } finally { ui.unmount(); f.runtime.retire(); }
  });

  it('is not ruled out by an empty list from before the night', async () => {
    const f = fixture({ sites: 2 });
    Object.assign(f.tasks, { savedAt: Date.now() - 9 * 3_600_000, savedBeforeDecision: true });
    const ui = home(f, '/#home-activity');
    const agents = () => ui.container.querySelector('[data-home-agents]');
    try {
      await elapsed(100);
      expect(lead()).toBe('Checking for new decisions');
      expect(screen.getByRole('link', { name: 'Check requests' })).toBeVisible();
      expect(screen.getByText('Queue not fully read.')).toBeVisible();
      expect(agents()).toHaveTextContent('outdated');
      await elapsed(30_000);
      expect(lead()).toBe(decision);
      expect(agents()).not.toHaveTextContent('outdated');

      // Once a recent list is empty, Home says so, and a hidden page that
      // keeps it overnight does not say it on return.
      f.answer();
      await elapsed(HOSTED_WALL_REFRESH_MS);
      expect(lead()).toBe('Nothing needs your decision');
      expect(screen.queryByText('Queue not fully read.')).toBeNull();
      await keeps('Nothing needs your decision', 600);
      focusManager.setFocused(false);
      await elapsed(9 * 3_600_000);
      act(() => focusManager.setFocused(true));
      expect(lead()).toBe('Checking for new decisions');
      await elapsed(100);
      expect(lead()).toBe('Checking for new decisions');
      await elapsed(30_000);
      expect(lead()).toBe('Nothing needs your decision');
    } finally { ui.unmount(); f.runtime.retire(); }
  });

  it('is ruled out once the change stream says that an old, empty list is still right', async () => {
    let source!: EventTarget;
    const page = Object.assign(new EventTarget(), { document: { readyState: 'complete' }, navigator: {},
      EventSource: class extends EventTarget { constructor() { super(); source = this; } close() {} } }) as unknown as Window;
    const f = fixture({ sites: 2, mode: 'standalone', page });
    Object.assign(f.tasks, { savedAt: Date.now() - 9 * 3_600_000, savedBeforeDecision: true, ntasksUp: false });
    const ui = home(f);
    try {
      act(() => { source.dispatchEvent(new Event('open')); });
      await elapsed(100);
      expect(lead()).toBe('The last task update is out of date');
      const reads = f.count(work);
      const now = new Date().toISOString();
      act(() => { source.dispatchEvent(new MessageEvent('fresh', { data: JSON.stringify({ topic: 'work', times: { generatedAt: now, capturedAt: now } }) })); });
      await elapsed(100);
      expect(lead()).toBe('Nothing needs your decision');
      expect(screen.queryByText('Queue not fully read.')).toBeNull();
      expect(f.count(work)).toBe(reads);
    } finally { ui.unmount(); f.runtime.retire(); }
  });

  it('gives way to a read that failed or could not run', async () => {
    const f = fixture({ sites: 2 });
    const ui = home(f);
    try {
      await elapsed(100);
      f.failing.add(work);
      await elapsed(HOSTED_WALL_REFRESH_MS + 2_000);
      expect(lead()).toBe('Couldn’t check your decisions');
      f.failing.clear();
      await elapsed(HOSTED_WALL_REFRESH_MS);
      expect(lead()).toBe(decision);
      act(() => onlineManager.setOnline(false));
      await elapsed(windowMs);
      expect(lead()).toBe('The last task update is out of date');
      act(() => onlineManager.setOnline(true));
      await elapsed(100);
      expect(lead()).toBe(decision);
    } finally { onlineManager.setOnline(true); ui.unmount(); f.runtime.retire(); }
  });

  it('stays when an answer is newer than the last tick of the clock', async () => {
    const f = fixture({ sites: 2, mode: 'standalone' });
    const ui = home(f);
    try {
      await elapsed(20_000);
      f.tasks.savedAt = Date.now();
      await act(() => f.runtime.queries.invalidateQueries({ queryKey: ['work'] }));
      await elapsed(100);
      expect(lead()).toBe(decision);
    } finally { ui.unmount(); f.runtime.retire(); }
  });
});

it('clears a decision in both places on a quick return from the embedded task page', async () => {
  const f = fixture({ sites: 2 });
  const before = home(f);
  try {
    await elapsed(100);
    expect(before.container.querySelectorAll('a[href="/tasks/fixture-decision?project=first.example"]')).toHaveLength(2);
  } finally { before.unmount(); }
  f.answer();
  const after = home(f);
  try {
    await elapsed(100);
    expect(f.count(work)).toBe(2);
    expect(after.container.querySelectorAll('a[href="/tasks/fixture-decision?project=first.example"]')).toHaveLength(0);
    expect(after.container.querySelector('section[aria-labelledby="today-title"] a')).toBeNull();
  } finally { after.unmount(); f.runtime.retire(); }
});

it('drops only refused Home data when the same workspace returns without access to those reads', async () => {
  const f = fixture();
  const ui = home(f);
  try {
    await elapsed(100);
    expect(screen.getByRole('link', { name: 'Private decision before action' })).toBeVisible();
    expect(ui.container.querySelector('[data-overview-numbers]')).not.toBeNull();
    focusManager.setFocused(false);
    await elapsed(windowMs);
    for (const path of [work, providers, health, detail]) f.denied.add(path);
    focusManager.setFocused(true);
    await elapsed(1_500);
    expect(f.deniedOrUnknown.map(reply => reply.path).sort()).toEqual([work, providers, health, detail].sort());
    expect(screen.queryByText('Private decision before action')).toBeNull();
    expect(ui.container.querySelector('[data-nav-alarm]')).toBeNull();
    expect(ui.container.querySelector('[data-health-snapshot] time')).toBeNull();
    expect(ui.container.querySelector('[data-overview-numbers]')).toBeNull();
    expect(ui.container.querySelector('[data-one-site-lead]')).not.toBeNull();
  } finally { ui.unmount(); f.runtime.retire(); }
});

it.each(['hosted', 'standalone'] as const)('keeps active %s monitoring and task reads on their existing clocks', async mode => {
  const f = fixture({ mode });
  const monitor = renderHook(() => { useWork(); useConnections(); }, { wrapper: f.wrapper });
  try {
    await elapsed(100);
    expect([work, health, providers].map(f.count)).toEqual([1, 1, 1]);
    await elapsed(30_000);
    expect([work, health, providers].map(f.count)).toEqual([2, 2, 1]);
    await elapsed(270_000);
    expect([work, health, providers].map(f.count)).toEqual([11, 11, 2]);
    focusManager.setFocused(false);
    await elapsed(windowMs);
    expect([work, health, providers].map(f.count)).toEqual([11, 11, 2]);
    monitor.unmount();
    const disabled = renderHook(() => useWork({ enabled: false, watch: false }), { wrapper: f.wrapper });
    try {
      focusManager.setFocused(true);
      await elapsed(61_000);
      expect(f.count(work)).toBe(11);
    } finally { disabled.unmount(); }
  } finally { monitor.unmount(); f.runtime.retire(); }
});
