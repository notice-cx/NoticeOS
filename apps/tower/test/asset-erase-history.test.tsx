import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { ArchiveCard } from '@/routes/asset-detail/AssetRetirement';
import type { AssetDetailPayload } from '@shared/asset-detail';
import type { AssetSettingsChange } from '@shared/asset-removal';
import { everyTabPayload } from './asset-detail-fixture';

// Erase history on the Settings tab: offered only once a product is removed,
// it names what goes and needs the product's name typed before it runs. Whoever
// cannot save settings (a view-only member, a backup preview, the demo) sees it
// disabled and sends nothing.

const runtimes: ReturnType<typeof createBrowserRuntime>[] = [];
const ID = '11111111-1111-4111-8111-111111111111';
const RESTORE: AssetSettingsChange = { ops: [], undo: [], slug: 'restore' };

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.retire();
  window.localStorage.clear();
});

function hosted({ demo, ...access }: { workspaceRole?: 'viewer' | 'owner'; backupPreview?: true; demo?: true }) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const path = new URL(String(input instanceof Request ? input.url : input), window.location.origin).pathname;
    if (path === '/api/config') return Response.json({ writable: true, reason: null, sources: {} });
    if (path.endsWith('/erase')) return Response.json({ ok: true, asset: 'meadow.example', deleted: 42 });
    return Response.json({});
  });
  const runtime = createBrowserRuntime<(keepalive: boolean) => Promise<void>>(
    demo ? { mode: 'demo', workspaceId: ID, clientGeneration: 0 }
      : { mode: 'hosted', principalId: ID, sessionId: ID, workspaceId: ID, clientGeneration: 1 },
    { origin: window.location.origin, fetch, storage: window.localStorage, sendAnswer: async () => {} },
  );
  runtimes.push(runtime);
  const renderAs = (ui: React.ReactNode) => render(
    <BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'Workspace', ...access }}>
      <QueryClientProvider client={runtime.queries}>
        <MemoryRouter>{ui}</MemoryRouter>
      </QueryClientProvider>
    </BrowserRuntimeProvider>,
  );
  const writes = () => fetch.mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET');
  return { renderAs, writes };
}

function withAsset(asset: Partial<AssetDetailPayload['asset']>): AssetDetailPayload['asset'] {
  return { ...everyTabPayload().asset, id: 'meadow.example', displayName: 'Meadow Board', ...asset };
}

describe('Erase history', () => {
  it('is offered for a removed product only, not a monitored or an archived one', () => {
    const { renderAs } = hosted({ workspaceRole: 'owner' });
    const timeline = everyTabPayload().annotations;
    const monitored = renderAs(<ArchiveCard asset={withAsset({ status: 'live', storedStatus: 'live' })} timeline={timeline} />);
    expect(screen.queryByRole('button', { name: 'Erase history…' })).toBeNull();
    monitored.unmount();
    const archived = renderAs(<ArchiveCard asset={withAsset({ status: 'retired', storedStatus: 'retired', removed: false })} timeline={timeline} />);
    expect(screen.queryByRole('button', { name: 'Erase history…' })).toBeNull();
    archived.unmount();
    renderAs(<ArchiveCard asset={withAsset({ status: 'retired', storedStatus: 'retired', removed: true })} timeline={timeline}
      settingsRestore={RESTORE} />);
    const buttons = screen.getAllByRole('button').map(button => button.textContent);
    expect(buttons.indexOf('Erase history…')).toBeGreaterThan(buttons.indexOf('Restore'));
  });

  it('names what goes and runs only once the product name is typed', async () => {
    const { renderAs, writes } = hosted({ workspaceRole: 'owner' });
    renderAs(<ArchiveCard asset={withAsset({ status: 'retired', storedStatus: 'retired', removed: true })}
      timeline={everyTabPayload().annotations} settingsRestore={RESTORE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Erase history…' }));
    const confirm = document.querySelector('[data-erase-confirm]');
    expect(confirm?.textContent).toContain('Its reports and readings');
    expect(confirm?.textContent).toContain('Its alerts');
    expect(confirm?.textContent).toContain('Its revenue and cost records');
    expect(confirm?.textContent).toContain('Its changes and notes');
    expect(confirm?.textContent).toContain('Its goal, corrections and approvals');
    expect(confirm?.textContent).toContain('Its report files and data panels');
    expect(confirm?.querySelector('[data-erase-files]')?.textContent).toMatch(/deleted within an hour, and backups keep their copies until they expire, 30 days by default/u);
    expect(confirm?.textContent).toContain('Past portfolio totals drop by its amounts');
    expect(confirm?.querySelector('[data-erase-keeps]')?.textContent).toContain('still counts toward the monthly data cap');
    const name = screen.getByRole('textbox', { name: /Type Meadow Board to confirm/ });
    expect(name).toBeRequired();
    const erase = screen.getByRole('button', { name: 'Erase history' });
    expect(erase).toBeDisabled();
    fireEvent.change(name, { target: { value: 'Meadow' } });
    expect(erase).toBeDisabled();
    fireEvent.click(erase);
    expect(writes()).toEqual([]);
    fireEvent.change(name, { target: { value: 'Meadow Board' } });
    expect(erase).toBeEnabled();
    fireEvent.click(erase);
    await waitFor(() => expect(writes()).toHaveLength(1));
    const [url, init] = writes()[0]!;
    expect(new URL(String(url), window.location.origin).pathname).toBe('/api/assets/meadow.example/erase');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ confirm: 'meadow.example' });
    await waitFor(() => expect(document.querySelector('[data-erase-confirm]')).toBeNull());
  });
});

describe('Erased files', () => {
  it.each([
    ['deleting', 'History erased, deleting its filesThis takes up to an hour.'],
    ['left', 'History erased, some files are leftNotice keeps trying to delete them.'],
    ['deleted', 'History and files deleted Sep 1, 2026'],
  ] as const)('shows when they are %s', (state, text) => {
    const { renderAs } = hosted({ workspaceRole: 'viewer' });
    renderAs(<ArchiveCard asset={withAsset({ status: 'retired', storedStatus: 'retired', removed: true, erasedFiles: { state, at: '2026-09-01T10:00:00.000Z' } })}
      timeline={everyTabPayload().annotations} settingsRestore={RESTORE} />);
    expect(screen.getByRole('status').textContent).toBe(text);
  });

  it('says that an archive of every product stays', () => {
    const { renderAs } = hosted({ workspaceRole: 'viewer' });
    renderAs(<ArchiveCard asset={withAsset({ status: 'retired', storedStatus: 'retired', removed: true, erasedFiles: { state: 'deleted', at: '2026-09-01T10:00:00.000Z', tables: true } })}
      timeline={everyTabPayload().annotations} settingsRestore={RESTORE} />);
    expect(screen.getByRole('status').textContent).toMatch(/^History and files deleted Sep 1, 2026.*archive of older records.*stays/);
  });
});

describe.each([
  { who: 'a view-only member', access: { workspaceRole: 'viewer' } as const },
  { who: 'a backup preview', access: { workspaceRole: 'owner', backupPreview: true } as const },
  { who: 'the demo', access: { demo: true } as const },
])('Erase history for $who', ({ access }) => {
  it('is disabled and sends no write', async () => {
    const { renderAs, writes } = hosted(access);
    renderAs(<ArchiveCard asset={withAsset({ status: 'retired', storedStatus: 'retired', removed: true })}
      timeline={everyTabPayload().annotations} settingsRestore={RESTORE} />);
    const button = screen.getByRole('button', { name: 'Erase history…' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(document.querySelector('[data-erase-confirm]')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Erase history…' })).toBeDisabled());
    expect(writes()).toEqual([]);
  });
});
