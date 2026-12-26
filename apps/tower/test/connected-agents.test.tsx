import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { ConnectedAgentsSection } from '@/routes/settings/ConnectedAgentsSection';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { MemoryRouter } from 'react-router-dom';
import type { ApiTransport } from '@/lib/api';
import type { ConnectedAgent } from '@/lib/agent-access';
import { TASK_SERVICE_STATUS_PATH } from '@shared/tasks';
import { AGENT_ACCESS_PATHS } from '../../../scripts/agent-access.mjs';
import { WORKSPACE_SESSION_HEADER } from '../../../scripts/browser-request-policy.mjs';

const id = '11111111-1111-4111-8111-111111111111';
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const reader: ConnectedAgent = { clientId: 'reader-1', name: 'Example agent', scopes: ['tasks:read', 'evidence:read'], connectedAt: ago(72), lastSeenAt: ago(3) };
const reviewer: ConnectedAgent = { clientId: 'reviewer-1', name: 'Example reviewer', scopes: ['analysis:review'], connectedAt: ago(5), lastSeenAt: null };
const owned: ReturnType<typeof createBrowserRuntime>[] = [];
afterEach(() => { owned.splice(0).forEach(value => value.retire()); vi.restoreAllMocks(); });

/** The server's two calls over `agents`; `refuse` answers a disconnect with 403, and `ntasks` is the connected Ntasks. */
function server(agents: ConnectedAgent[], refuse = false, ntasks: string | null = null) {
  return vi.fn<ApiTransport>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === TASK_SERVICE_STATUS_PATH && ntasks) return Response.json({ connected: true, origin: ntasks, projects: null });
    // What the connect steps below the list read: connect-agent.test.tsx covers them.
    if (init?.method !== 'POST') return Response.json({}, { status: 503 });
    const body = JSON.parse(String(init.body));
    expect(new Headers(init?.headers).get(WORKSPACE_SESSION_HEADER)).toBe(id);
    if (path === AGENT_ACCESS_PATHS.connected) return Response.json({ agents });
    expect(path).toBe(AGENT_ACCESS_PATHS.disconnect);
    if (refuse) return Response.json({ error: 'refused' }, { status: 403 });
    agents.splice(agents.findIndex(agent => agent.clientId === body.clientId), 1);
    return Response.json({ ok: true });
  });
}
function mount(fetch: ApiTransport, mode: 'hosted' | 'standalone' | 'demo' = 'hosted', backupPreview?: true) {
  const owner = mode === 'hosted' ? { mode, principalId: id, sessionId: id, workspaceId: id, clientGeneration: 1 }
    : mode === 'demo' ? { mode, workspaceId: id, clientGeneration: 1 } : { mode, clientGeneration: 1 };
  const runtime = createBrowserRuntime(owner, { origin: window.location.origin, fetch, sendAnswer: async () => {} });
  owned.push(runtime);
  return render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Example workspace', workspaceRole: 'viewer', backupPreview }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter><ConnectedAgentsSection /></MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>);
}
const disconnects = (fetch: ReturnType<typeof server>) =>
  fetch.mock.calls.filter(([input]) => String(input).endsWith(AGENT_ACCESS_PATHS.disconnect)).map(([, init]) => JSON.parse(String(init?.body)));

it('shows a viewer which agents they allowed, what each may do in Notice and when it was last seen, when that is known', async () => {
  mount(server([reader, reviewer]));
  const first = (await screen.findByText('Example agent')).closest('li')!;
  expect(within(first).getAllByRole('listitem').map(item => item.textContent)).toEqual(['Read product reports, including revenue and costs, and research']);
  expect(screen.getByText(/signs in to Ntasks separately/u)).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
  expect(first.textContent).toContain('Connected 3d ago · Last seen 3h ago');
  const second = screen.getByText('Example reviewer').closest('li')!;
  expect(second.textContent).toContain('Connected 5h ago');
  expect(second.textContent).not.toContain('Last seen');
});

it.each([['with agents in Notice', [reader]], ['with none', []]])('links once to the page that ends an agent in the connected Ntasks, %s', async (_case, agents) => {
  mount(server([...agents], false, 'https://ntasks.example.com'));
  const link = await screen.findByRole('link', { name: 'end that sign-in in Ntasks' });
  expect(link.getAttribute('href')).toBe('https://ntasks.example.com/tasks/settings/agents');
  expect(screen.queryByText('Example agent') !== null).toBe(agents.length > 0);
});

it('disconnects one agent after a second press, says so and keeps the others', async () => {
  const fetch = server([reader, reviewer]);
  mount(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect Example agent' }));
  expect(disconnects(fetch)).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm disconnecting Example agent' }));
  const said = await screen.findByText('Example agent is disconnected.');
  expect(document.activeElement).toBe(said);
  expect(disconnects(fetch)).toEqual([{ clientId: 'reader-1' }]);
  expect(screen.queryByRole('button', { name: 'Disconnect Example agent' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Disconnect Example reviewer' })).toBeEnabled();
});

it('keeps an agent in the list when it could not be disconnected', async () => {
  const fetch = server([reader], true);
  mount(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect Example agent' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm disconnecting Example agent' }));
  await screen.findByText("Couldn't disconnect Example agent. Try again.");
  expect(screen.getByText('Example agent')).toBeTruthy();
});

it.each([['standalone'], ['demo'], ['hosted', true]] as const)('asks nothing in %s mode without agents of its own', async (mode, preview?: true) => {
  const fetch = vi.fn<ApiTransport>();
  const { container } = mount(fetch, mode, preview);
  await waitFor(() => expect(container.textContent).toBe(''));
  expect(fetch).not.toHaveBeenCalled();
});
