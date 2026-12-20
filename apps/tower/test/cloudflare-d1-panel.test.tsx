import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { render as renderOwned } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { act, render, fireEvent, screen, waitFor } from './render';
import * as api from '@/lib/api';
import { CloudflareD1Panel } from '@/routes/integrations/CloudflareD1Panel';
import { ConnectPanel } from '@/components/ConnectPanel';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { integrationProvider } from '@noticeos/contract';
import type { D1Receipt, D1Status } from '@noticeos/contract/cloudflare-d1';

const accountId = 'a'.repeat(32), databaseId = '11111111-1111-4111-8111-111111111111';
const inventory = { accountId, databases: [{ id: databaseId, name: 'Example database' }] };
const initial: D1Status = { accountId, selection: null, accountMismatch: false, receipts: [] };
const receipt: D1Receipt = { version: 1, accountId, databaseId, asset: 'example.com', runId: '22222222-2222-4222-8222-222222222222',
  startedAt: '2026-10-01T12:00:00Z', finishedAt: '2026-10-01T12:00:01Z', state: 'complete', bytes: 42, sha256: 'b'.repeat(64), failure: null };
beforeEach(() => vi.restoreAllMocks());
function panel(canSave = true, connect = false) {
  const body = <CloudflareD1Panel inventory={inventory} names={new Map([['example.com', 'Example']])} canSave={canSave} onChanged={async () => {}} />;
  return render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>{connect ? <ConnectPanel provider={integrationProvider('cloudflare')!} canConnect onClose={() => {}}
    presentation="inline" onConnect={async () => ({ verdict: 'accepted', checkedAt: receipt.startedAt, facts: { databases: 1, cloudflareD1: inventory } })}
    next={() => body} /> : body}</QueryClientProvider></MemoryRouter>);
}
function managePanel() {
  const connect = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <ConnectPanel provider={integrationProvider('cloudflare')!} canConnect opened="sites" presentation="inline" onClose={() => {}}
      onConnect={connect} next={() => <CloudflareD1Panel names={new Map([['example.com', 'Example']])} canSave onChanged={async () => {}} />} />
  </QueryClientProvider>);
  return connect;
}
it('opens Manage without carried inventory, then loads the saved database mapping without writes', async () => {
  let resolve!: (value: D1Status) => void;
  const pending = new Promise<D1Status>(done => { resolve = done; });
  const read = vi.spyOn(api, 'fetchD1Status').mockReturnValue(pending);
  const save = vi.spyOn(api, 'saveD1Selection');
  const exportDatabase = vi.spyOn(api, 'exportD1Database');
  const connect = managePanel();
  expect(screen.getByText('Loading databases')).toBeVisible();
  expect(read).toHaveBeenCalledWith(true);
  await act(async () => resolve({ ...initial, databases: inventory.databases,
    selection: { version: 1, accountId, targets: [{ databaseId, asset: 'example.com' }] } }));
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Example database' })).toBeChecked());
  expect(screen.getByRole('combobox', { name: 'Product for Example database' })).toHaveValue('example.com');
  expect(read).toHaveBeenCalledTimes(1);
  expect(connect).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(exportDatabase).not.toHaveBeenCalled();
});
it('lets Manage retry a failed inventory read and show an empty database list', async () => {
  const read = vi.spyOn(api, 'fetchD1Status').mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValue({ ...initial, databases: [] });
  managePanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry databases' }));
  await screen.findByText('No D1 databases');
  expect(read.mock.calls).toEqual([[true], [true]]);
});
it('loads without randomUUID and keeps one read per panel session, including StrictMode', async () => {
  const read = vi.spyOn(api, 'fetchD1Status').mockResolvedValue(initial);
  const client = new QueryClient();
  const body = () => <StrictMode><QueryClientProvider client={client}>
    <CloudflareD1Panel inventory={inventory} names={new Map([['example.com', 'Example']])} canSave onChanged={async () => {}} />
  </QueryClientProvider></StrictMode>;
  const descriptor = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
  Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });
  try {
    const view = render(body());
    await screen.findByRole('checkbox', { name: 'Example database' });
    view.rerender(body());
    expect(read).toHaveBeenCalledTimes(1);
    view.unmount();
    read.mockResolvedValue({ ...initial, accountMismatch: true });
    render(body());
    await screen.findByText('Account changed · choose databases again');
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    if (descriptor) Object.defineProperty(crypto, 'randomUUID', descriptor);
    else Reflect.deleteProperty(crypto, 'randomUUID');
    client.clear();
  }
});
it('connects then explicitly selects an asset and starts backup with one action', async () => {
  const read = vi.spyOn(api, 'fetchD1Status').mockResolvedValue(initial);
  const save = vi.spyOn(api, 'saveD1Selection').mockResolvedValue(initial);
  const run = vi.spyOn(api, 'exportD1Database').mockResolvedValue(receipt);
  panel(true, true);
  fireEvent.change(screen.getByLabelText('Account ID'), { target: { value: accountId } });
  fireEvent.change(screen.getByLabelText('API token'), { target: { value: crypto.randomUUID() } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  const database = await screen.findByRole('checkbox', { name: 'Example database' });
  expect(read).toHaveBeenCalledWith(false);
  fireEvent.click(database);
  expect(screen.getByRole('button', { name: 'Clear selection' })).toBeDisabled();
  fireEvent.change(screen.getByRole('combobox', { name: 'Product for Example database' }), { target: { value: 'example.com' } });
  expect(screen.getByText('Selected databases join nightly backups.')).toBeVisible();
  expect(screen.getByText('Export temporarily blocks database queries.')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Back up selected' }));
  await screen.findByText('Export stored');
  expect(screen.getByRole('link', { name: 'View full backup history' })).toHaveAttribute('href', '/health/operations/backup');
  expect(screen.getByText(/Full backups create fresh exports/)).toBeVisible();
  expect(save).toHaveBeenCalledWith({ version: 1, accountId, targets: [{ databaseId, asset: 'example.com' }] });
  expect(run).toHaveBeenCalledWith(accountId, databaseId);
  expect(save.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]!);
});
it('hosted selection offers manual export without promising nightly backups', async () => {
  const runtime = createBrowserRuntime<never>({ mode: 'hosted', principalId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(), workspaceId: crypto.randomUUID(), clientGeneration: 1 }, {
    origin: window.location.origin, fetch: async () => Response.json(initial), sendAnswer: async () => {},
  });
  const view = renderOwned(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Example' }}>
    <QueryClientProvider client={runtime.queries}>
      <CloudflareD1Panel inventory={inventory} names={new Map([['example.com', 'Example']])} canSave onChanged={async () => {}} />
    </QueryClientProvider>
  </BrowserRuntimeProvider>);
  try {
    await screen.findByRole('checkbox', { name: 'Example database' });
    expect(screen.getByText('D1 databases')).toBeVisible();
    expect(screen.queryByText('Nightly D1 backups')).toBeNull();
    expect(screen.queryByText('Selected databases join nightly backups.')).toBeNull();
    expect(screen.getByText('Export temporarily blocks database queries.')).toBeVisible();
  } finally { view.unmount(); runtime.retire(); }
});
it('shows a stored export failure on its database and preserves the saved selection', async () => {
  vi.spyOn(api, 'fetchD1Status').mockResolvedValue({ ...initial, selection: { version: 1, accountId, targets: [{ databaseId, asset: 'example.com' }] } });
  vi.spyOn(api, 'saveD1Selection').mockResolvedValue(initial);
  vi.spyOn(api, 'exportD1Database').mockResolvedValue({ ...receipt, state: 'failed', bytes: null, sha256: null, failure: 'access_denied' });
  panel();
  const button = await screen.findByRole('button', { name: 'Back up selected' });
  fireEvent.click(button);
  await screen.findByText('Review D1 export permission');
  expect(screen.getByRole('checkbox', { name: 'Example database' })).toBeChecked();
});
it('shows what Cloudflare answered only for the failed run it belongs to', async () => {
  const failed = { ...receipt, state: 'failed' as const, bytes: null, sha256: null, failure: 'access_denied' as const };
  const held = { ...initial, selection: { version: 1 as const, accountId, targets: [{ databaseId, asset: 'example.com' }] } };
  const read = vi.spyOn(api, 'fetchD1Status').mockResolvedValue({ ...held, receipts: [{ databaseId, latest: failed, complete: null, provider: { status: 403, code: 10000 } }] });
  vi.spyOn(api, 'saveD1Selection').mockResolvedValue(initial);
  vi.spyOn(api, 'exportD1Database').mockResolvedValue({ ...failed, runId: crypto.randomUUID(), failure: 'timeout' });
  panel();
  await screen.findByText('Review D1 export permission · HTTP 403 · Code 10000');
  read.mockResolvedValue({ ...held, receipts: [{ databaseId, latest: failed, complete: null, provider: { status: 403, code: 10000 } }] });
  fireEvent.click(screen.getByRole('button', { name: 'Back up selected' }));
  await screen.findByText('Export timed out · try again');
  expect(screen.queryByText(/HTTP 403/)).toBeNull();
});
it('requires explicit remapping after account change and disables effects for a reader', async () => {
  vi.spyOn(api, 'fetchD1Status').mockResolvedValue({ ...initial, accountMismatch: true, selection: { version: 1, accountId: 'b'.repeat(32), targets: [{ databaseId, asset: 'example.com' }] } });
  const save = vi.spyOn(api, 'saveD1Selection').mockResolvedValue(initial);
  panel(false);
  await screen.findByText('Account changed · choose databases again');
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Example database' })).not.toBeChecked());
  expect(screen.getByRole('checkbox')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Clear selection' })).toBeDisabled();
  expect(save).not.toHaveBeenCalled();
});
it('replaces carried inventory when the accepted account changed before the panel loaded', async () => {
  const currentId = crypto.randomUUID();
  const read = vi.spyOn(api, 'fetchD1Status').mockResolvedValueOnce({ ...initial, accountId: 'b'.repeat(32) })
    .mockResolvedValue({ ...initial, accountId: 'b'.repeat(32), databases: [{ id: currentId, name: 'Current database' }] });
  panel();
  await screen.findByRole('checkbox', { name: 'Current database' });
  expect(screen.queryByRole('checkbox', { name: 'Example database' })).toBeNull();
  expect(read.mock.calls).toEqual([[false], [true]]);
});
