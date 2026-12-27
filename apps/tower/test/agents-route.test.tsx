import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readAgentStats, type ModelStats } from '@noticeos/contract/agent-stats';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { ConnectedAgentWork } from '@/routes/agents/ConnectedAgentWork';
import { item, project, NOW_ISO, NOW_MS } from './tasks-next-fixtures';
import type { WorkItem, WorkProject } from '@shared/work';
import { AgentsRoute } from '@/routes/AgentsRoute';
import type { AssetCard } from '@shared/wall';
import { WorkerRows } from '@/routes/agents/agent-panels';

const state = vi.hoisted(() => ({ read: vi.fn(), assets: [] as AssetCard[], needsNtasks: false }));
beforeEach(() => { state.assets = []; state.needsNtasks = false; });
vi.mock('@/hooks/useWall', () => ({ useWall: () => ({ data: { assets: state.assets } }) }));
vi.mock('@/hooks/useWork', () => ({ useWork: () => ({ data: undefined }) }));
vi.mock('@/hooks/useAgentWork', () => ({ useAgentWork: state.read }));
vi.mock('@/hooks/useTaskService', () => ({ useNeedsNtasks: () => state.needsNtasks }));
afterEach(cleanup);
const empty = () => ({ live: true, projects: 2, complete: true, pending: false, broken: [] as string[], failed: false, work: readAgentStats([], Date.parse('2026-10-15T12:00:00Z')) });
const row = (over: Partial<ModelStats> = {}): ModelStats => ({ id: 'Other', name: 'Other', inHand: 2, blocked: 1, days: [0, 0, 0, 1, 0, 1, 1], week: 3, lastWeek: 0, medianHours: 2, shipped: null, ...over });

it('directs an installation without Ntasks to its task-project settings', () => {
  state.read.mockReturnValue({ ...empty(), work: null, failed: true });
  state.needsNtasks = true;
  function SettingsLocation() { const location = useLocation(); return <output>{location.pathname}{location.search}</output>; }
  render(<MemoryRouter initialEntries={['/agents']}><Routes>
    <Route path="/agents" element={<AgentsRoute />} />
    <Route path="/settings/*" element={<SettingsLocation />} />
  </Routes></MemoryRouter>);
  expect(screen.queryByText("Couldn't read any task project")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('link', { name: 'Set up Ntasks' }));
  expect(screen.getByRole('status')).toHaveTextContent('/settings/task-projects');
});

it('shows empty activity once and keeps the task action without empty model panels', () => {
  state.read.mockReturnValue(empty());
  render(<MemoryRouter><AgentsRoute /></MemoryRouter>);
  expect(screen.queryByRole('region', { name: 'Velocity' })).not.toBeInTheDocument();
  expect(document.querySelector('[data-agent-rows]')).toBeNull();
  expect(screen.getByRole('link', { name: 'Review tasks →' })).toHaveAttribute('href', '/tasks');
});

it('qualifies partial figures and a failed refresh', () => {
  const stats = { ...empty(), complete: false, failed: true };
  stats.work.velocity.weeks[0]!.total = 1;
  stats.work.velocity.weeks[0]!.counts = { Other: 1 };
  stats.work.velocity.keys = ['Other'];
  state.read.mockReturnValue(stats);
  const page = render(<MemoryRouter><AgentsRoute /></MemoryRouter>);
  const chart = () => screen.getByRole('region', { name: 'Velocity' });
  // By role: a message that screen readers are not told about is not found here.
  const statuses = () => screen.queryAllByRole('status').flatMap(status => status.getAttribute('data-status-for') ?? []);
  expect(chart()).not.toHaveTextContent('projects are missing');
  expect(statuses()).toEqual(['agents:refresh']);
  state.read.mockReturnValue({ ...stats, broken: ['Example'] });
  page.rerender(<MemoryRouter><AgentsRoute /></MemoryRouter>);
  expect(chart()).toHaveTextContent('projects are missing');
  expect(statuses()).toEqual(['agents:projects', 'agents:refresh']);
  expect(document.querySelector('[data-status-for="agents:projects"]')).toHaveTextContent('Example');
  state.read.mockReturnValue({ ...stats, failed: false });
  page.rerender(<MemoryRouter><AgentsRoute /></MemoryRouter>);
  expect(statuses()).toEqual([]);
});

it('says how many of the weeks’ closes were tasks created and closed the same day, where Ntasks counts them', () => {
  const stats = empty();
  const [first, second] = stats.work.velocity.weeks.slice(-3);
  Object.assign(first!, { total: 10, counts: { Other: 10 }, sameDay: { Other: 7 } });
  Object.assign(second!, { total: 4, counts: { Other: 4 }, sameDay: { Other: 1 } });
  stats.work.velocity.keys = ['Other'];
  state.read.mockReturnValue(stats);
  const page = render(<MemoryRouter><AgentsRoute /></MemoryRouter>);
  const chart = screen.getByRole('region', { name: 'Velocity' });
  expect(chart.querySelector('[data-agents-same-day]')).toHaveTextContent('8 of 14 created and closed the same day');
  // The newest settled week, in the chart's words.
  expect(within(chart).getByRole('img').getAttribute('aria-label')).toContain('(Other 4), 1 created and closed the same day');

  // An Ntasks that does not count them sends no sameDay, and the page claims none.
  for (const week of stats.work.velocity.weeks) delete week.sameDay;
  state.read.mockReturnValue({ ...stats });
  page.rerender(<MemoryRouter><AgentsRoute /></MemoryRouter>);
  expect(screen.getByRole('region', { name: 'Velocity' }).querySelector('[data-agents-same-day]')).toBeNull();
  expect(within(screen.getByRole('region', { name: 'Velocity' })).getByRole('img').getAttribute('aria-label')).not.toContain('same day');
});

it('renders one compact statistics row per model without task or agent details', () => {
  render(<WorkerRows workers={[row()]} />);
  expect(screen.getAllByRole('row')).toHaveLength(2);
  expect(screen.getByRole('rowheader', { name: 'Other' })).toBeInTheDocument();
});

it("shows each model's changes shipped only where merges are recorded", () => {
  const { shipped: _shipped, ...older } = row();
  const page = render(<WorkerRows workers={[row(), { ...older, id: "o3 mini", name: "o3 mini" } as ModelStats]} />);
  expect(screen.getAllByRole('columnheader')).toHaveLength(5);
  page.rerender(<WorkerRows workers={[row({ shipped: 4 }), row({ id: 'GPT-6.1 Sol', name: 'GPT-6.1 Sol', shipped: 0 }), row({ id: 'o3 mini', name: 'o3 mini' })]} />);
  const [, first, second, third] = screen.getAllByRole('row');
  expect(screen.getAllByRole('columnheader')).toHaveLength(6);
  expect(within(first!).getAllByRole('cell')[0]).toHaveTextContent('4');
  expect(within(second!).getAllByRole('cell')[0]).toHaveTextContent('0');
  // Not measured is not zero.
  expect(within(third!).getAllByRole('cell')[0]).not.toHaveTextContent(/\d/u);
});

it('leads with changes shipped against the 7 days before, and falls back to tasks closed without merges', () => {
  const stats = empty();
  stats.work = { ...stats.work, week: 12, lastWeek: 4, shipped: 3, shippedLastWeek: 1 };
  state.read.mockReturnValue(stats);
  const page = render(<MemoryRouter><AgentsRoute /></MemoryRouter>);
  const answer = () => page.container.querySelector('[data-agents-answer]')!;
  expect(answer()).toHaveTextContent(/^3 /u);
  expect(answer()).toHaveTextContent('(1)');
  stats.work.shippedLastWeek = null;
  page.rerender(<MemoryRouter><AgentsRoute /></MemoryRouter>);
  expect(answer()).not.toHaveTextContent('previous week');
  // An Ntasks older than the shipped counts answers none of them.
  const { shipped: _shipped, shippedLastWeek: _before, ...older } = stats.work;
  state.read.mockReturnValue({ ...stats, work: older });
  page.rerender(<MemoryRouter><AgentsRoute /></MemoryRouter>);
  expect(answer()).toHaveTextContent(/^12 /u);
  expect(answer()).toHaveTextContent('(4)');
});

it('limits sample history to the known week and offers model details on demand', () => {
  const stats = empty();
  stats.work.week = 3;
  stats.work.workers = [row()];
  stats.work.velocity.weeks.at(-1)!.total = 3;
  state.read.mockReturnValue(stats);
  const runtime = createBrowserRuntime({ mode: 'demo', workspaceId: crypto.randomUUID(), clientGeneration: 1 },
    { origin: location.origin, fetch: vi.fn(), sendAnswer: async () => {} });
  const page = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Example' }}>
    <MemoryRouter><AgentsRoute /></MemoryRouter>
  </BrowserRuntimeProvider>);
  try {
    const report = page.container.querySelector('[data-agents-answer]');
    expect(report).toHaveTextContent(/^3 /);
    expect(report).not.toHaveTextContent('previous week');
    expect(screen.queryByRole('region', { name: 'Velocity' })).toBeNull();
    const models = page.container.querySelector('[data-agent-rows]')!;
    expect(models).not.toBeVisible();
    fireEvent.click(screen.getByText('Model details'));
    expect(models).toBeVisible();
  } finally { page.unmount(); runtime.retire(); }
});

it('groups an agent across products with active work ahead of decisions holding other tasks', () => {
  const waiting = item({ id: 'me-request' });
  const held = item({ id: 'me-task', assignee: 'agent:Codex', status: 'blocked', dependencies: [{ id: waiting.id, type: 'blocks' }] });
  const working = item({ id: 'pi-task', assignee: 'agent:Codex', status: 'in_progress', title: 'Check the export' });
  const projects = [
    project({ blocked: [held], waiting: [waiting] }),
    project({ asset: 'pine.example', name: 'Pine', inProgress: [working] }),
  ];
  const board = () => <MemoryRouter><ConnectedAgentWork nowMs={NOW_MS} work={{ capturedAt: NOW_ISO, projects }} failed={false} /></MemoryRouter>;
  const page = render(board());
  const agent = within(screen.getByRole('article', { name: 'Codex' }));
  expect(agent.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([
    '/tasks/pi-task?project=pine.example', '/tasks/me-task?project=meadow.example', '/tasks/me-request?project=meadow.example',
  ]);
  expect(agent.getByRole('link', { name: /Check the export/ })).toHaveTextContent('In progress');
  projects[1]!.inProgress = Array.from({ length: 5 }, (_, i) => ({ ...working, id: 'pi-' + i }));
  page.rerender(board());
  expect(agent.getByRole('link', { name: 'Review decision' })).toBeVisible();
  fireEvent.click(agent.getByText('View 2 more tasks'));
  expect(agent.getAllByRole('link')).toHaveLength(7);
});

it('places model activity and measured work outcomes on the Agents report', () => {
  const stats = empty();
  stats.work.blocked = 3;
  stats.work.inHand = 2;
  stats.work.workers = [row({ id: 'Claude Opus 5.5', name: 'Claude Opus 5.5', blocked: 1 }), row({ blocked: 3 })];
  stats.work.velocity.weeks[0]!.total = 1;
  stats.work.velocity.weeks[0]!.counts = { Other: 1 };
  stats.work.velocity.keys = ['Other'];
  stats.work.velocity.names = { Other: 'Other' };
  state.read.mockReturnValue(stats);
  const measured = (id: string, proven: boolean) => ({ id, displayName: id, work: null, watches: { open: 1, latest: { outcome: 'ship_confirmed',
    nextCheckDate: null, closedAt: '2026-10-14T10:00:00Z', effect: { method: proven ? 'comparison' : 'before-after', verdict: proven ? 'benefit' : 'not-proven',
      reason: proven ? null : 'no-comparison', pct: 12, low: proven ? 8 : null, high: proven ? 16 : null, proven } } } }) as unknown as AssetCard;
  state.assets = [measured('compared.example', true), measured('before-after.example', false)];
  const page = render(<MemoryRouter><AgentsRoute /></MemoryRouter>);
  expect(page.container.querySelector('[data-agents-blocked]')).toHaveTextContent('3');
  expect([...page.container.querySelectorAll('[data-agent-row]')].map(row => row.getAttribute('data-agent-row'))).toEqual(['Claude Opus 5.5', 'Other']);
  expect(screen.getByRole('region', { name: 'Velocity' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Work outcomes' })).toHaveTextContent('1 proven · 2 being watched');
});

it('keeps outside work attached to its product and treats an old assignment as unconfirmed', () => {
  const capturedAt = '2026-10-15T12:00:00Z';
  const now = Date.parse(capturedAt);
  const job = (id: string, assignee: string, status = 'in_progress'): WorkItem => ({
    id, title: 'Review ' + id, assignee, status, issueType: 'task', priority: 2, updatedAt: capturedAt,
    closedAt: null, parent: null, deferUntil: null,
  });
  const project = { name: 'Library', asset: 'example.com', ok: true,
    inProgress: [job('a-1', 'agent:Codex'), job('a-2', 'person:Alex'), job('a-3', 'service:calendar')],
    blocked: [job('a-4', 'service:tools/agent', 'blocked')],
  } as WorkProject;
  const body = (nowMs: number, failed = false) => <MemoryRouter basename="/east" initialEntries={['/east/agents']}>
    <ConnectedAgentWork work={{ projects: [project, { ...project, ok: false, asset: 'other' }], capturedAt }} failed={failed} nowMs={nowMs} />
  </MemoryRouter>;
  const page = render(body(now));
  expect(screen.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([
    '/east/tasks/a-4?project=example.com', '/east/tasks/a-1?project=example.com',
  ]);
  expect(screen.getByText('Blocked')).toBeVisible();
  expect(screen.getAllByText(/Updated just now/)).toHaveLength(2);
  expect(screen.queryByRole('button')).toBeNull();

  const request = { ...job('a-5', 'person:Alex', 'open'), choices: null };
  project.waiting = [request];
  const edge = { id: request.id, type: 'related' };
  project.blocked![0]!.dependencies = [edge];
  page.rerender(body(now));
  expect(screen.queryByRole('link', { name: 'Review decision' })).toBeNull();
  edge.type = 'blocks';
  page.rerender(body(now));
  expect(screen.getByRole('link', { name: 'Review decision' })).toHaveAttribute('href', '/east/tasks/a-5?project=example.com');
  expect(screen.getByRole('link', { name: 'Open task' })).toHaveAttribute('href', '/east/tasks/a-4?project=example.com');
  page.rerender(body(now, true));
  expect(screen.queryByRole('link', { name: 'Review decision' })).toBeNull();
  expect(screen.queryByText('In progress')).toBeNull();
  page.rerender(body(now + 180000));
  expect(screen.getAllByText('Status unknown')).toHaveLength(2);
  expect(screen.getAllByRole('link')).toHaveLength(2);
});
