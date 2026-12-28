import { INTEGRATION_PROVIDERS } from '@noticeos/contract';
import { readAgentStats } from '@noticeos/contract/agent-stats';
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskSourceSection } from '@/components/TaskSourceSection';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { AgentsRoute } from '@/routes/AgentsRoute';
import { AssetDetailRoute } from '@/routes/AssetDetailRoute';
import { AssetsRoute } from '@/routes/AssetsRoute';
import { WallRoute } from '@/routes/WallRoute';
import { ANALYSIS_WORKFLOWS_PATH } from '@shared/analysis-workflows';
import type { AssetDetailView } from '@shared/asset-detail-views';
import { cardWorkOf, snapshotInbox, snapshotNeedsYou, wallAttentionTasksOf, wallNextUpOf, type TaskReading } from '@shared/board-readings';
import { HOSTED_WALL_REFRESH_MS } from '@shared/wall';
import { everyTabPayload, viewOf } from './asset-detail-fixture';
import { wallMoneyResponse } from './critical-response-fixtures';
import { item, payload, project } from './tasks-next-fixtures';

const START = Date.parse('2026-07-06T12:00:00.000Z');
const MINUTE = 60_000;
const site = 'meadow.example';
const question = 'Approve the invented spend';
const workspaceId = '11111111-1111-4111-8111-111111111111';
const owner = { mode: 'hosted', clientGeneration: 1, workspaceId, sessionId: '22222222-2222-4222-8222-222222222222', principalId: '33333333-3333-4333-8333-333333333333' };
const empty = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };
const layout = { version: 1, rows: ['needs', 'loop', 'work', 'next', 'sites'].map(type => ({ id: type, height: 'auto', widgets: [{ id: type, type, width: 1,
  ...(type === 'sites' ? { settings: { metrics: [{ id: 'tasks', source: 'asset-work', display: 'multi', size: 'standard' }] } } : {}) }] })) };

// A test plays up to half an hour of an open page, which a busy machine does
// not always finish within the default five seconds.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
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

/** A customer server: it answers with the tasks it saved. Only the Wall and
 * the task board ask Ntasks for newer ones, behind that answer: at most once a
 * minute, and never within a minute of the last reply. `savedEmpty` and
 * `emptyNow`: the decision is not in the saved tasks, or not in Ntasks. */
function fixture(mode: 'hosted' | 'standalone' = 'hosted') {
  const server = { savedAt: Date.now(), askedAt: -Infinity, ntasksUp: true, savedEmpty: false, emptyNow: false, failing: new Set<string>(), reads: [] as string[] };
  const ask = () => {
    if (Date.now() - server.askedAt < MINUTE) return;
    server.askedAt = Date.now();
    if (server.ntasksUp && Date.now() - server.savedAt >= MINUTE) setTimeout(() => { Object.assign(server, { savedAt: Date.now(), savedEmpty: server.emptyNow }); }, 2_000);
  };
  const decision = item({ id: 'md-gate', title: question, issueType: 'gate', priority: 1, createdAt: '2026-07-01T12:00:00.000Z' });
  const blocked = item({ id: 'md-held', title: 'Ship the invented page', status: 'blocked', assignee: 'agent:Claude', dependencies: [{ id: 'md-gate', type: 'blocks', status: 'open' }] });
  const counts = { open: 3, highPriority: 1, ready: 0, inProgress: 0, blocked: 1, closedRecent: 0, deferred: 0, waiting: 1 };
  const board = () => project(server.savedEmpty
    ? { asset: site, name: 'Meadow Board', counts: { ...counts, open: 0, highPriority: 0, blocked: 0, waiting: 0 } }
    : { asset: site, name: 'Meadow Board', counts, waiting: [decision], blocked: [blocked] });
  const reading = (): TaskReading => ({ capturedAt: new Date(server.savedAt).toISOString(), projects: [{ ...board(), waitingUrgent: server.savedEmpty ? 0 : 1,
    attentionTasks: { items: server.savedEmpty ? [] : [{ ...decision, decision: true }], complete: true } }] });
  const wall = (generatedAt: string, tasks: TaskReading) => {
    const cards = cardWorkOf(tasks);
    return wallMoneyResponse({ generatedAt, osTimeZone: 'UTC', attention: [], snoozed: [], dashboard: { wall: { layout, history: [] } },
      system: { assetId: 'root-os', hasPulse: true, spendTodayUsd: 0, dailyCapUsd: 1, ingest: { fresh: 1, stale: 0, notExpected: 0, expected: 1 }, scheduledLanes: [] },
      assets: [{ id: site, displayName: 'Meadow Board', status: 'live', openError: 0, openWarn: 0, work: cards.get(site) ?? null, dataSources: [],
        pulseReceivedAt: generatedAt, firstReportAt: generatedAt, activeUsers: empty, searchClicks: empty, netPeriod: '2026-07',
        booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 }, forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
        netByMonthCurrency: 'USD', netByMonth: [], netByMonthProvisionalFrom: null }],
      operator: snapshotNeedsYou(tasks), workProjects: [cards.get(site) ?? null], next: wallNextUpOf(tasks, new Date()), attentionTasks: wallAttentionTasksOf(tasks) });
  };
  const runtime = createBrowserRuntime(mode === 'hosted' ? owner : { mode, clientGeneration: 1 }, {
    origin: location.origin,
    fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const path = url.pathname;
      server.reads.push(path);
      if (server.failing.has(path)) return new Response(null, { status: 500 });
      const generatedAt = new Date().toISOString();
      const tasks = reading();
      if (['/api/wall', '/api/work'].includes(path)) ask();
      switch (path) {
        case '/api/wall': return Response.json(wall(generatedAt, tasks));
        case '/api/work': return Response.json({ ...payload([board()]), generatedAt, capturedAt: tasks.capturedAt });
        case `/api/assets/${site}`: {
          const report = everyTabPayload();
          return Response.json(viewOf({ ...report, generatedAt, operator: snapshotInbox(tasks, site), flags: { ...report.flags, openError: 0 } }, url.searchParams.get('view') as AssetDetailView));
        }
        case '/api/integrations/health': return Response.json({ generatedAt, available: true, items: [], events: [] });
        case '/api/integrations/providers': return Response.json({ generatedAt, keyPresent: true, blockers: [], keyReason: null,
          providers: INTEGRATION_PROVIDERS.map(provider => ({ provider, assets: [], credential: null })) });
        case '/api/task-source': return Response.json({ connected: 'snapshots', sources: [{ id: 'snapshots', connected: true, projects: 1, readAt: tasks.capturedAt, failing: 0 }] });
        case '/api/tasks/capabilities': return Response.json({ live: true });
        case `${ANALYSIS_WORKFLOWS_PATH}/agent-work`: return Response.json({ generatedAt, runs: [], more: { open: false, finished: false, unread: false }, checks: [], pause: { version: 0, all: false, products: [] } });
        case '/api/tasks/agent-stats': return Response.json({ readAt: generatedAt, projects: 1, broken: [], stats: readAgentStats([], Date.now()) });
        default: return new Response(null, { status: 404 });
      }
    },
    sendAnswer: async () => {},
  });
  const open = (path: string) => {
    const wrapper = ({ children }: { children: ReactNode }) => <BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Synthetic', workspaceRole: 'operator' }}>
      <QueryClientProvider client={runtime.queries}>{children}</QueryClientProvider>
    </BrowserRuntimeProvider>;
    return render(<MemoryRouter initialEntries={[path]}><Routes>
      <Route path="/assets" element={<AssetsRoute />} />
      <Route path="/assets/:id/:tab?" element={<AssetDetailRoute />} />
      <Route path="/agents" element={<AgentsRoute />} />
      <Route path="/wall" element={<WallRoute />} />
      <Route path="/settings" element={<TaskSourceSection />} />
    </Routes></MemoryRouter>, { wrapper });
  };
  return { server, runtime, open, count: (path: string) => server.reads.filter(read => read === path).length };
}

/** What a page says about its tasks: the waiting decision as it is now, or a
 * warning about its age. Portfolio has no warning; it takes the decision away. */
function claim() {
  const page = document.body.textContent ?? '';
  const warned = /Snapshot stale|Task status stale|Last known|outdated|Current activity is unknown/iu.test(page)
    || document.querySelector('[data-site-work] [data-age-state]') !== null;
  return page.includes(question) && !warned ? 'current' : 'old';
}
async function stays(expected: 'current' | 'old', minutes: number) {
  for (let at = 10; at <= minutes * 60; at += 10) {
    await elapsed(10_000);
    expect(claim(), `after ${at} seconds`).toBe(expected);
  }
}

describe.each([
  { page: 'Portfolio', path: '/assets', reads: ['/api/wall', '/api/work'] },
  { page: 'a product page', path: `/assets/${site}`, reads: [`/api/assets/${site}`] },
  { page: 'Agents', path: '/agents', reads: ['/api/work'] },
  { page: 'the TV dashboard', path: '/wall', reads: ['/api/wall'] },
])('the tasks on $page of a customer', ({ path, reads }) => {
  it('stay current while the page is open and its reads are answered', async () => {
    const f = fixture();
    const ui = f.open(path);
    try {
      await elapsed(200);
      expect(claim()).toBe('current');
      await stays('current', 11);
      expect(f.count('/api/wall')).toBe(1 + Math.floor(11 * MINUTE / HOSTED_WALL_REFRESH_MS));
    } finally { ui.unmount(); f.runtime.retire(); }
  });

  it('are out of date once Ntasks no longer answers the server, until it does', async () => {
    const f = fixture();
    const ui = f.open(path);
    try {
      await elapsed(200);
      f.server.ntasksUp = false;
      await elapsed(16 * MINUTE);
      await stays('old', 1);
      f.server.ntasksUp = true;
      await elapsed(2 * HOSTED_WALL_REFRESH_MS + MINUTE);
      await stays('current', 1);
    } finally { ui.unmount(); f.runtime.retire(); }
  });

  it('are out of date once the reads fail', async () => {
    const f = fixture();
    const ui = f.open(path);
    try {
      await elapsed(200);
      for (const read of reads) f.server.failing.add(read);
      await elapsed(16 * MINUTE);
      await stays('old', 1);
    } finally { ui.unmount(); f.runtime.retire(); }
  });

  it('are out of date after two minutes in a standalone installation', async () => {
    const f = fixture('standalone');
    f.server.ntasksUp = false;
    const ui = f.open(path);
    try {
      await elapsed(200);
      expect(claim()).toBe('current');
      await elapsed(90_000);
      expect(claim()).toBe('current');
      await elapsed(MINUTE);
      expect(claim()).toBe('old');
    } finally { ui.unmount(); f.runtime.retire(); }
  });
});

it('never asks on Portfolio for an approval that was given overnight', async () => {
  const f = fixture();
  Object.assign(f.server, { emptyNow: true, savedAt: Date.now() - 9 * 60 * MINUTE });
  const ui = f.open('/assets');
  try {
    await elapsed(200);
    expect(document.body.textContent).toContain('Meadow Board');
    await stays('old', 11);
    // Once the Wall's own tasks are recent, the board is no longer read.
    expect(f.count('/api/work')).toBeLessThan(5);
  } finally { ui.unmount(); f.runtime.retire(); }
});

it.each([
  { page: 'Portfolio', path: '/assets', seconds: 30 },
  { page: 'Agents', path: '/agents', seconds: 30 },
  { page: 'a product page', path: `/assets/${site}`, seconds: 60 },
  { page: 'the TV dashboard', path: '/wall', seconds: HOSTED_WALL_REFRESH_MS / 1000 },
])('does not pass last night’s tasks on $page for current ones, and has new ones after its next read', async ({ path, seconds }) => {
  const f = fixture();
  f.server.savedAt = Date.now() - 9 * 60 * MINUTE;
  const ui = f.open(path);
  try {
    await elapsed(200);
    expect(claim()).toBe('old');
    await elapsed((seconds + 5) * 1000);
    await stays('current', 5);
  } finally { ui.unmount(); f.runtime.retire(); }
});

it.each([
  { page: 'Portfolio', path: '/assets', seconds: 30, clear: null },
  { page: 'Agents', path: '/agents', seconds: 30, clear: null },
  { page: 'a product page', path: `/assets/${site}`, seconds: 60, clear: 'Nothing waiting' },
  { page: 'the TV dashboard', path: '/wall', seconds: HOSTED_WALL_REFRESH_MS / 1000, clear: 'Nothing needs attention' },
])('does not say on $page that nothing waits, from last night’s empty list', async ({ path, seconds, clear }) => {
  const text = () => document.body.textContent ?? '';
  const f = fixture();
  Object.assign(f.server, { savedEmpty: true, savedAt: Date.now() - 9 * 60 * MINUTE });
  const ui = f.open(path);
  try {
    await elapsed(200);
    expect(text()).not.toMatch(/Nothing (waiting|needs)/u);
    await elapsed((seconds + 5) * 1000);
    await stays('current', 1);
  } finally { ui.unmount(); f.runtime.retire(); }

  if (!clear) return;
  const fresh = fixture();
  fresh.server.savedEmpty = true;
  const recent = fresh.open(path);
  try {
    await elapsed(200);
    expect(text()).toContain(clear);
  } finally { recent.unmount(); fresh.runtime.retire(); }
});

it.each([
  { place: 'the loop on the TV dashboard', path: '/wall', fine: 'for you to decide', old: 'for you to decide · stale' },
  { place: 'the details of a saved analysis', path: `/assets/${site}`, fine: 'Tasks as of', old: 'Outdated', details: 'About this saved analysis' },
  { place: 'the task database in Settings', path: '/settings', fine: 'Available', old: 'Stale' },
])('waits 15 minutes for Ntasks before it calls the tasks old in $place', async ({ path, fine, old, details }) => {
  const f = fixture();
  Object.assign(f.server, { ntasksUp: false, savedEmpty: true });
  const ui = f.open(path);
  const text = () => (details ? screen.getByRole('tooltip') : document.body).textContent;
  try {
    await elapsed(200);
    if (details) fireEvent.click(screen.getByRole('button', { name: details }));
    await elapsed(14 * MINUTE);
    expect(text()).toContain(fine);
    expect(text()).not.toContain(old);
    await elapsed(2 * MINUTE);
    expect(text()).toContain(old);
  } finally { ui.unmount(); f.runtime.retire(); }
});
