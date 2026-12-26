import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it } from 'vitest';
import { ConnectAgent } from '@/routes/settings/ConnectAgent';
import { BrowserRuntimeProvider, type BrowserContextValue } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { TASK_SERVICE_STATUS_PATH } from '@shared/tasks';
import { wallMoneyResponse } from './critical-response-fixtures';

const id = '11111111-1111-4111-8111-111111111111';
const none = { currency: 'USD', revenue: 0, cost: 0, net: 0 };
const assetMoney = { booked: none, forecast: none, netPeriod: '2026-11', netByMonth: [], netByMonthCurrency: null, netByMonthProvisionalFrom: null };
const here = window.location.origin;
const owned: ReturnType<typeof createBrowserRuntime>[] = [];
afterEach(() => owned.splice(0).forEach(value => value.retire()));

function mount({ products = 1, ntasks, role = 'owner', name = 'Example workspace' }: { products?: number; name?: string;
  ntasks?: { connected: boolean | null; origin: string | null }; role?: BrowserContextValue['workspaceRole'] } = {}) {
  const runtime = createBrowserRuntime({ mode: 'hosted', principalId: id, sessionId: id, workspaceId: id, clientGeneration: 1 }, {
    origin: here, sendAnswer: async () => {}, fetch: async input => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/wall') return Response.json(wallMoneyResponse({ osTimeZone: 'Etc/UTC',
        assets: Array.from({ length: products }, (_, index) => ({ id: `product-${index}.example.com`, displayName: `Product ${index}`, status: 'live', ...assetMoney })) }));
      if (path === TASK_SERVICE_STATUS_PATH && ntasks) return Response.json({ projects: null, ...ntasks });
      return Response.json({}, { status: 503 });
    } });
  owned.push(runtime);
  return render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: name, workspaceRole: role }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter><ConnectAgent /></MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>).container;
}
const text = (container: HTMLElement, step: string) => container.querySelector(`[data-connect="${step}"]`)?.textContent ?? null;

it('gives the chosen client the commands for this server and for the connected Ntasks', async () => {
  const container = mount({ ntasks: { connected: true, origin: 'https://ntasks.example.com' } });
  await waitFor(() => expect(text(container, 'ntasks')).toBe(
    'claude mcp add --scope user --transport http ntasks https://ntasks.example.com/api/mcp\nclaude mcp login ntasks'));
  expect(text(container, 'notice')).toBe(`claude mcp add --scope user --transport http notice ${here}/api/mcp\nclaude mcp login notice`);
  expect(text(container, 'question')).toContain('my workspace "Example workspace"');
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  expect(text(container, 'notice')).toBe(`codex mcp add notice --url ${here}/api/mcp`);
  expect(text(container, 'ntasks')).toBe('codex mcp add ntasks --url https://ntasks.example.com/api/mcp');
});

it.each([['Zoë & Søn', true], ["O'Neill, Maps (EU)", true], ['Maps $(id)', false], ['Maps `id`', false], ['Maps" ; id "', false],
  ['Maps\\', false], ['Maps !!', false], ['Maps\nid', false]])('puts the workspace name %j in the first question: %s', (name, named) => {
  const question = text(mount({ name }), 'question');
  expect(question).toMatch(/^Use Notice.*Which of my products changed most/u);
  expect(question?.includes(name)).toBe(named);
});

it('sends an owner to what is missing: a first product, and Ntasks', async () => {
  const container = mount({ products: 0, ntasks: { connected: false, origin: null } });
  expect((await screen.findByRole('link', { name: 'Add a product' })).getAttribute('href')).toBe('/assets/new');
  expect((await screen.findByRole('link', { name: 'Set up Ntasks' })).getAttribute('href')).toBe('/settings/task-projects');
  expect(text(container, 'question')).toBeNull();
  expect(text(container, 'ntasks')).toBeNull();
});

it.each([['a viewer', { role: 'viewer', ntasks: { connected: false, origin: null }, products: 0 }],
  ['an address that a shell could run', { ntasks: { connected: true, origin: 'https://$(id).example' } }],
  ['an unread Ntasks status', {}]] as const)('leaves the Ntasks step out for %s', async (_case, input) => {
  const container = mount(input);
  await waitFor(() => expect(owned[0]!.queries.isFetching()).toBe(0), { timeout: 4000 });
  expect(text(container, 'question')).not.toBeNull();
  expect(screen.queryByText('Connect Ntasks')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
});
