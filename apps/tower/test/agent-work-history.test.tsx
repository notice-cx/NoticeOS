import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyRunCommand, newRunControl, noteAgentCall, runControlView, type AgentRun, type AgentWorkResponse, type RunControl } from '@shared/agent-runs';
import type { WorkPayload } from '@shared/work';
import type { ApiTransport } from '@/lib/api';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { WorkHistory } from '@/routes/agents/WorkHistory';
import { workEntries } from '@/routes/agents/work-entries';
import { item, NOW_ISO, NOW_MS, payload, project } from './tasks-next-fixtures';

const ID = '11111111-1111-4111-8111-111111111111', WORKFLOW = '22222222-2222-4222-8222-222222222222';
const HOUR = 3_600_000;
const mine = { clientId: 'client-1', principalId: ID };
const agents = [
  { clientId: 'client-1', name: 'Example agent', scopes: ['analysis:review'], connectedAt: NOW_ISO, lastSeenAt: NOW_ISO },
  { clientId: 'client-2', name: 'Second agent', scopes: ['analysis:review'], connectedAt: NOW_ISO, lastSeenAt: NOW_ISO },
  { clientId: 'client-3', name: 'Reader agent', scopes: ['evidence:read'], connectedAt: NOW_ISO, lastSeenAt: NOW_ISO },
];
const opened = (hours = 0) => noteAgentCall(newRunControl(), mine, NOW_MS - hours * HOUR)!;
const command = (control: RunControl, action: 'stop' | 'take-over') => applyRunCommand(control, { action }, ID, NOW_MS)!;
const run = (id: string, control: RunControl, change: Partial<AgentRun> = {}): AgentRun => ({ id, workflowId: WORKFLOW, workflowEnabled: true, name: `Review ${id}`, purpose: 'Which pages lost clicks?',
  products: ['meadow.example'], source: 'manual', retryOf: null, createdAt: NOW_ISO, completedAt: null, outcome: null, summary: null, findings: 0, evidence: 2, finishedBy: null, taskId: null,
  control: runControlView(control, ID), mayPublish: false, ...change });
const reply = (runs: AgentRun[], change: Partial<AgentWorkResponse> = {}): AgentWorkResponse =>
  ({ generatedAt: NOW_ISO, runs, more: { open: false, finished: false, unread: false }, checks: [], pause: { version: 0, all: false, products: [] }, ...change });
const agent = { assignee: 'codex', status: 'in_progress' };
const list = (over: Partial<Parameters<typeof workEntries>[0]>) => Object.fromEntries(Object.entries(workEntries({ workFailed: false, agents, now: NOW_MS, customer: false, ...over }))
  .map(([group, entries]) => [group, entries.map(({ title, state }) => `${title}: ${state}`)]));

describe('one history of work', () => {
  it('groups runs, tasks and Notice’s own work by what is known about each', () => {
    const closed = (id: string, change = {}) => item({ id, title: id, assignee: 'codex', status: 'closed', closedAt: NOW_ISO, ...change });
    expect(list({
      agentWork: reply([run('a', opened()), run('b', opened(2)), run('c', newRunControl()), run('d', command(opened(), 'stop')), run('e', command(opened(), 'take-over'))], { checks: [
        { taskId: 'md-met', asset: 'meadow.example', outcome: 'ship_confirmed', at: NOW_ISO }, { taskId: 'md-missed', asset: 'meadow.example', outcome: 'kill_confirmed', at: NOW_ISO },
        { taskId: 'md-open', asset: 'meadow.example', outcome: null, at: NOW_ISO }] }),
      work: payload([project({ inProgress: [item({ ...agent, title: 'now' }), item({ ...agent, title: 'quiet', updatedAt: '2026-07-30T12:00:00Z' }), item({ ...agent, assignee: null, title: 'nobody' })],
        recentlyClosed: [closed('md-met'), closed('md-missed'), closed('md-open'), closed('md-dropped', { resolution: 'wont-do' })] })]),
      workflows: { workflows: [{ id: 'portfolio-brief', latest: null, active: null, history: [], runs: [
        { id: 'brief', workflowId: 'portfolio-brief', definitionVersion: 1, startedAt: NOW_ISO, finishedAt: NOW_ISO, state: 'succeeded', steps: [] },
        { id: 'cut-off', workflowId: 'portfolio-brief', definitionVersion: 1, startedAt: NOW_ISO, state: 'running', steps: [] }] }] },
    })).toEqual({
      stalled: ['Portfolio briefing: unknown', 'Review b: stale', 'quiet: stale'],
      active: ['Review a: working', 'Review d: stop-requested', 'Review e: yours', 'now: working'],
      waiting: ['Review c: waiting'],
      finished: ['md-met: verified', 'md-missed: missed', 'md-open: reported', 'md-dropped: failed', 'Portfolio briefing: completed'],
    });
  });

  it('calls open tasks unknown when their snapshot is old, and keeps closed ones', () => {
    const work = payload([project({ inProgress: [item({ ...agent, title: 'now' })], recentlyClosed: [item({ title: 'done', assignee: 'codex', status: 'closed', closedAt: NOW_ISO })] })]);
    expect(list({ work: { ...work, capturedAt: '2026-08-01T10:00:00Z' } })).toMatchObject({ stalled: ['now: unknown'], active: [], finished: ['done: reported'] });
    expect(list({ work, workFailed: true })).toMatchObject({ stalled: ['now: unknown'] });
    // A customer server answers with tasks up to two of its five-minute reads old.
    const aged = (minutes: number, customer: boolean) => list({ customer, work: { ...work, capturedAt: new Date(NOW_MS - minutes * 60_000).toISOString() } });
    expect(aged(10, true)).toMatchObject({ active: ['now: working'], stalled: [] });
    for (const old of [aged(16, true), aged(10, false)]) expect(old).toMatchObject({ active: [], stalled: ['now: unknown'] });
  });

  it('times a run on the server’s clock, not this browser’s', () => {
    const agentWork = reply([run('a', opened())]);
    for (const now of [NOW_MS - 5 * HOUR, NOW_MS + 5 * HOUR]) expect(list({ agentWork, now })).toMatchObject({ active: ['Review a: working'] });
    expect(list({ agentWork, readAgo: 2 * HOUR })).toMatchObject({ stalled: ['Review a: stale'] });
  });

  it('lists a run once when its task carries it', () => {
    const work = payload([project({ inProgress: [item({ ...agent, id: 'md-run', title: 'task for the run' })] })]);
    expect(list({ work, agentWork: reply([run('a', opened(), { taskId: 'md-run' })]) })).toMatchObject({ active: ['Review a: working'], stalled: [] });
  });

  it('says a disconnected or replaced agent may still be running', () => {
    const only = (control: RunControl, known = agents) => Object.values(workEntries({ agentWork: reply([run('a', control)]), workFailed: false, customer: false, agents: known, now: NOW_MS })).flat()[0]!;
    expect(only(opened(), []).notes.join()).toMatch(/A disconnected agent is disconnected.*does not confirm that it stopped/u);
    expect(only(opened()).notes).toEqual([]);
    expect(only(command(opened(), 'take-over'))).toMatchObject({ who: 'You', notes: [expect.stringMatching(/^Example agent opened an earlier assignment and may still be running/u)] });
  });
});

const owned: ReturnType<typeof createBrowserRuntime>[] = [];
afterEach(() => { owned.splice(0).forEach(value => value.retire()); });
function mount(initial: AgentWorkResponse, { role = 'owner', work, refuse = false }: { role?: 'owner' | 'viewer'; work?: WorkPayload; refuse?: boolean } = {}) {
  let current = initial;
  const writes: { path: string; key: string | null; body: unknown }[] = [];
  const fetch = vi.fn<ApiTransport>(async (input, init) => {
    const path = new URL(String(input), window.location.origin).pathname;
    if (path === '/api/agent-access/connected') return Response.json({ agents });
    if (path === '/api/work' && work) return Response.json(work);
    if (path === '/api/analysis-workflows/agent-work' && init?.method !== 'POST') return Response.json(current);
    if (init?.method === 'POST') {
      writes.push({ path, key: new Headers(init.headers).get('Idempotency-Key'), body: JSON.parse(String(init.body)) });
      return refuse ? Response.json({ error: 'analysis_run_reassigned' }, { status: 409 }) : Response.json({});
    }
    return Response.json({ error: 'unavailable' }, { status: 503 });
  });
  const runtime = createBrowserRuntime({ mode: 'hosted', principalId: ID, sessionId: ID, workspaceId: ID, clientGeneration: 1 }, { origin: window.location.origin, fetch, sendAnswer: async () => {} });
  owned.push(runtime);
  render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Example workspace', workspaceRole: role }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter><WorkHistory nowMs={NOW_MS} tasks={Boolean(work)} /></MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>);
  return { writes, answer: (next: AgentWorkResponse) => { current = next; } };
}
const open = async (title: string) => {
  const row = (await screen.findByText(title)).closest('li')!;
  fireEvent.click(within(row).getByText(title));
  return within(row);
};

describe('controls', () => {
  it('keeps a stop shown as requested after the server accepts it', async () => {
    const page = mount(reply([run('a', opened())]));
    let row = await open('Review a');
    expect(row.getByText('Reported in progress')).toBeInTheDocument();
    fireEvent.click(row.getByRole('button', { name: 'Ask to stop' }));
    expect(page.writes).toEqual([]);
    page.answer(reply([run('a', command(opened(), 'stop'))]));
    fireEvent.click(within(row.getByRole('form', { name: 'Ask to stop' })).getByRole('button', { name: 'Ask to stop' }));
    await screen.findByText('Stop requested');
    expect(page.writes).toEqual([{ path: `/api/analysis-workflows/${WORKFLOW}/runs/a/control`, key: null, body: { action: 'stop', assignment: 1 } }]);
    row = within(screen.getByText('Review a').closest('li')!);
    expect(row.getByText(/That confirmation has not arrived/u)).toBeInTheDocument();
    expect(screen.queryByText('Confirmed stopped')).toBeNull();
    expect(row.queryByRole('button', { name: 'Ask to stop' })).toBeNull();
    expect(row.getByRole('button', { name: 'Take over' })).toBeInTheDocument();
  });

  it('hands work to a chosen agent that may do it, with a direction', async () => {
    const page = mount(reply([run('a', command(opened(), 'take-over'))]));
    const row = await open('Review a');
    fireEvent.click(row.getByRole('button', { name: 'Hand to an agent' }));
    const form = within(row.getByRole('form', { name: 'Hand to an agent' }));
    await waitFor(() => expect(form.getAllByRole('option').map(option => option.textContent)).toEqual(['Any connected agent that may submit reviews', 'Example agent', 'Second agent']));
    fireEvent.change(form.getByLabelText('Who does it'), { target: { value: 'client-2' } });
    fireEvent.change(form.getByLabelText(/^Direction/u), { target: { value: ' Look at phones first. ' } });
    fireEvent.click(form.getByRole('button', { name: 'Hand to an agent' }));
    await waitFor(() => expect(page.writes).toHaveLength(1));
    expect(page.writes[0]!.body).toEqual({ action: 'hand-over', assignment: 2, direction: 'Look at phones first.', clientId: 'client-2' });
  });

  it('sends an interrupted retry again under the same key', async () => {
    const page = mount(reply([run('a', opened())]), { refuse: true });
    const row = await open('Review a');
    fireEvent.click(row.getByRole('button', { name: 'Start again' }));
    const send = () => fireEvent.click(within(row.getByRole('form', { name: 'Start again' })).getByRole('button', { name: 'Start again' }));
    send();
    expect(await row.findByRole('alert')).toHaveTextContent('has changed. Refresh and try again');
    send();
    await waitFor(() => expect(page.writes).toHaveLength(2));
    expect(page.writes[0]!.body).toEqual({ retryOf: 'a', assignment: 1 });
    expect(page.writes[1]!.key).toBe(page.writes[0]!.key);
  });

  it('pauses after a second press and says what a pause does not do', async () => {
    const page = mount(reply([run('a', opened())]));
    fireEvent.click(await screen.findByRole('button', { name: 'Pause all agent work' }));
    expect(page.writes).toEqual([]);
    page.answer(reply([run('a', opened())], { pause: { version: 1, all: true, products: ['meadow.example'] } }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm: Pause all agent work' }));
    expect(await screen.findByText(/does not stop an agent’s app or its tasks in Ntasks/u)).toBeInTheDocument();
    expect(page.writes[0]!.body).toEqual({ expect: 0, paused: true });
    expect(screen.getByText('Paused')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Resume work on meadow.example' }));
    await waitFor(() => expect(page.writes).toHaveLength(2));
    expect(page.writes[1]!.body).toEqual({ expect: 1, paused: false, product: 'meadow.example' });
  });

  it('says when older unfinished work was left out', async () => {
    mount(reply([run('a', opened())], { more: { open: true, finished: false, unread: false } }));
    expect(await screen.findByText('Older unfinished analyses are not listed')).toBeInTheDocument();
  });

  it('gives a viewer the state and no control', async () => {
    mount(reply([run('a', opened())]), { role: 'viewer' });
    const row = await open('Review a');
    expect(row.getByText(/Cannot publish/u)).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('offers no control for a task, and says where the agent is controlled', async () => {
    const work = { ...payload([project({ inProgress: [item({ ...agent, title: 'Fix the recipe schema' })] })]) };
    mount(reply([]), { work });
    const row = await open('Fix the recipe schema');
    expect(row.getByText(/Notice cannot pause, stop or redirect this agent/u)).toBeInTheDocument();
    expect(row.queryAllByRole('button')).toEqual([]);
    expect(row.getByRole('link', { name: /^Open task/u })).toHaveAttribute('href', '/tasks/md-1w2?project=meadow.example');
  });
});
