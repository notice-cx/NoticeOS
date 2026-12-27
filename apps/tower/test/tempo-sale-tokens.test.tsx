import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { TempoMppSetup } from '@noticeos/contract/tempo-mpp';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { useSavedKeys } from '@/routes/asset-detail/RemoveLeftovers';
import { TempoMppIntegration } from '@/routes/integrations/TempoMppIntegration';

// On a customer server a workspace saves the token each of its products accepts
// for a sale record, and the schedule says when this server does not run it.

vi.mock('@/hooks/useSettings', () => ({ useSettings: () => ({ data: { collection: { schedules: null } } }) }));

const ID = '11111111-1111-4111-8111-111111111111';
const FIRST = 'first.example.com', SECOND = 'second.example.com', TOKEN = 'fixture-sale-token';
const runtimes: ReturnType<typeof createBrowserRuntime>[] = [];
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.retire(); });

function mount(ui: React.ReactNode, { saleTokens, role = 'owner', jobs = [], refuse }:
{ saleTokens: string[] | null; role?: 'owner' | 'viewer'; jobs?: string[]; refuse?: object }) {
  const setup: TempoMppSetup = { saleTokens, scan: null, payments: [], hasMore: false,
    settings: { chainId: 4217, wallet: `0x${'01'.repeat(20)}`, token: `0x${'02'.repeat(20)}`, startBlock: 1, enabled: true,
      mappings: [{ realm: 'one', asset: FIRST }, { realm: 'two', asset: FIRST }, { realm: 'three', asset: SECOND }] },
    assets: [{ id: FIRST, name: 'First site' }, { id: SECOND, name: 'Second site' }, { id: 'third.example.com', name: 'Third site' }] };
  const writes: { method: string; path: string; body: unknown }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input instanceof Request ? input.url : input), window.location.origin).pathname;
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      const body = JSON.parse(String(init!.body)) as { asset: string };
      writes.push({ method, path, body });
      if (refuse) return Response.json(refuse, { status: 422 });
      setup.saleTokens = [...(setup.saleTokens ?? []).filter(asset => asset !== body.asset), ...(method === 'PUT' ? [body.asset] : [])];
      return method === 'PUT' ? new Response(null, { status: 204 }) : Response.json({ removed: true, disconnected: true });
    }
    if (path === '/api/integrations/tempo-mpp') return Response.json(setup);
    if (path === '/api/workflows') return Response.json({ workflows: [], runtimeFresh: true, runtime: { registeredJobs: jobs, jobs: [] } });
    if (path === '/api/config') return Response.json({ writable: true, reason: null, sources: {} });
    return Response.json({}, { status: 404 });
  });
  const runtime = createBrowserRuntime<(keepalive: boolean) => Promise<void>>(
    { mode: 'hosted', principalId: ID, sessionId: ID, workspaceId: ID, clientGeneration: 1 },
    { origin: window.location.origin, fetch, storage: window.localStorage, sendAnswer: async () => {} });
  runtimes.push(runtime);
  render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Workspace', workspaceRole: role }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>);
  return writes;
}

it('saves, replaces and removes the sale record token of each mapped product, and never shows one', async () => {
  const writes = mount(<TempoMppIntegration />, { saleTokens: [] });
  const field = await screen.findByLabelText('First site');
  expect(screen.getAllByText('No token. Payments wait for a sale record.')).toHaveLength(2);
  expect(screen.queryByLabelText('Third site')).toBeNull();
  const save = screen.getByRole('button', { name: 'Save the token for First site' });
  expect(save).toBeDisabled();
  fireEvent.change(field, { target: { value: ` ${TOKEN} ` } });
  fireEvent.click(save);
  expect(await screen.findByText('Token saved')).toBeInTheDocument();
  expect(field).toHaveValue('');
  expect(screen.queryByRole('button', { name: 'Remove the token for Second site' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Remove the token for First site' }));
  await waitFor(() => expect(screen.queryByText('Token saved')).toBeNull());
  const path = '/api/integrations/tempo-mpp/site-token';
  expect(writes).toEqual([{ method: 'PUT', path, body: { asset: FIRST, token: TOKEN } }, { method: 'DELETE', path, body: { asset: FIRST } }]);
});

it.each([
  [{ error: 'invalid_credential', field: 'token', detail: 'Enter one token without spaces.' }, 'Enter one token without spaces.'],
  [{ error: 'credential_write_failed' }, 'Not saved. Try again.'],
])('says why a token was refused, and keeps the saved state as it was', async (refuse, shown) => {
  mount(<TempoMppIntegration />, { saleTokens: [SECOND], refuse });
  fireEvent.change(await screen.findByLabelText('Second site'), { target: { value: 'two words' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save the token for Second site' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(shown);
  expect(screen.getByText('Token saved')).toBeInTheDocument();
});

it('lets a viewer change no token', async () => {
  mount(<TempoMppIntegration />, { saleTokens: [FIRST], role: 'viewer' });
  expect(await screen.findByLabelText('First site')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Remove the token for First site' })).toBeDisabled();
});

it('offers no token fields where the installation keeps the tokens itself', async () => {
  mount(<TempoMppIntegration />, { saleTokens: null });
  await screen.findByRole('button', { name: 'Save settings' });
  expect(screen.queryByRole('region', { name: 'Sale record tokens' })).toBeNull();
});

it('says a schedule does not run on this server until the server lists its job', async () => {
  mount(<TempoMppIntegration />, { saleTokens: [], jobs: ['freshness'] });
  await waitFor(() => expect(document.querySelector('[data-schedule-not-running="tempo-mpp"]')).toHaveTextContent('Not running on this server'));
});

it('says nothing more beside a schedule this server runs', async () => {
  mount(<TempoMppIntegration />, { saleTokens: [], jobs: ['tempo-mpp'] });
  await screen.findByLabelText('First site');
  await waitFor(() => expect(runtimes[0]!.queries.getQueryData(['workflows', null])).toBeDefined());
  expect(document.querySelector('[data-schedule-not-running]')).toBeNull();
});

it('counts a saved sale record token among the keys a removed product leaves', async () => {
  function Keys({ asset }: { asset: string }) { return <p>{asset}: {useSavedKeys(asset).map(key => key.label).join()}</p>; }
  mount(<><Keys asset={FIRST} /><Keys asset={SECOND} /></>, { saleTokens: [FIRST] });
  expect(await screen.findByText(`${FIRST}: Tempo sale record token`)).toBeInTheDocument();
  expect(screen.getByText(`${SECOND}:`)).toBeInTheDocument();
});
