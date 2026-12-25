import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { AppToaster } from '@/lib/toaster';
import { DownloadFigures } from '@/routes/asset-detail/DownloadFigures';
import { everyTabPayload } from './asset-detail-fixture';

// Download CSV on the Settings tab: an owner's button. The server refuses
// everyone else whatever the page shows (customer-mode-routes.test.ts).

const ID = '11111111-1111-4111-8111-111111111111';
const FILE = '\uFEFFProduct,Date\r\nMeadow Board,2026-10-01\r\n';
const runtimes: ReturnType<typeof createBrowserRuntime>[] = [];
const saved: { name: string; file: Blob }[] = [];

beforeEach(() => {
  let file: Blob;
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: (blob: Blob) => { file = blob; return 'blob:figures'; }, revokeObjectURL: () => {} }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.href).toBe('blob:figures');
    saved.push({ name: this.download, file });
  });
});
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.retire();
  saved.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function open(access: { workspaceRole?: 'viewer' | 'operator' | 'owner'; backupPreview?: true }, mode: 'hosted' | 'standalone' | 'demo' = 'hosted',
  answer = () => new Response(FILE, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="meadow.example-figures-2026-10-10.csv"' } })) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => answer());
  const runtime = createBrowserRuntime<(keepalive: boolean) => Promise<void>>(
    mode === 'hosted' ? { mode, principalId: ID, sessionId: ID, workspaceId: ID, clientGeneration: 1 }
      : mode === 'demo' ? { mode, workspaceId: ID, clientGeneration: 0 } : { mode, clientGeneration: 0 },
    { origin: window.location.origin, fetch, storage: window.localStorage, sendAnswer: async () => {} });
  runtimes.push(runtime);
  render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Workspace', ...access }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter>
      <DownloadFigures asset={{ ...everyTabPayload().asset, id: 'meadow.example', displayName: 'Meadow Board' }} /><AppToaster />
    </MemoryRouter></QueryClientProvider></BrowserRuntimeProvider>);
  return fetch;
}
const button = () => screen.queryByRole('button', { name: 'Download CSV' });

it.each([['a hosted owner', { workspaceRole: 'owner' }, 'hosted'], ['a standalone operator', {}, 'standalone']] as const)(
  'saves the server’s file under its own name for %s', async (_who, access, mode) => {
    const fetch = open(access, mode);
    fireEvent.click(button()!);
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]!.name).toBe('meadow.example-figures-2026-10-10.csv');
    // The mark that makes Excel read the names as UTF-8 is still there.
    expect([...new Uint8Array(await saved[0]!.file.arrayBuffer()).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetch.mock.calls[0]![0])).pathname).toBe('/api/assets/meadow.example/figures');
    await waitFor(() => expect(button()).toBeEnabled());
  });

it.each([['an operator', { workspaceRole: 'operator' }, 'hosted'], ['a viewer', { workspaceRole: 'viewer' }, 'hosted'],
  ['a backup preview', { workspaceRole: 'owner', backupPreview: true }, 'hosted'], ['the demo', {}, 'demo']] as const)(
  'is not offered to %s', (_who, access, mode) => {
    open(access, mode);
    expect(button()).toBeNull();
  });

it('says so when the server refuses, and saves nothing', async () => {
  open({ workspaceRole: 'owner' }, 'hosted', () => Response.json({ error: 'workspace_entry_unavailable' }, { status: 403 }));
  fireEvent.click(button()!);
  expect(await screen.findByText('Couldn’t download the figures.')).toBeInTheDocument();
  expect(saved).toEqual([]);
});
