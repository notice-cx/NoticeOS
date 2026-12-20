import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { ArchiveCard } from '@/routes/asset-detail/AssetRetirement';
import { AssetSettingsPanel } from '@/routes/asset-detail/SettingsTab';
import type { AssetDetailPayload } from '@shared/asset-detail';
import { everyTabPayload } from './asset-detail-fixture';

// A hosted member who may not save settings sees the stage buttons, disabled,
// and pressing one sends nothing.

const runtimes: ReturnType<typeof createBrowserRuntime>[] = [];
const ID = '11111111-1111-4111-8111-111111111111';

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.retire();
  window.localStorage.clear();
});

/** A hosted workspace whose transport answers every read with `detail` and
 * records every request. */
function hosted(access: { workspaceRole: 'viewer' | 'owner'; backupPreview?: true }) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
  const runtime = createBrowserRuntime<(keepalive: boolean) => Promise<void>>(
    { mode: 'hosted', principalId: ID, sessionId: ID, workspaceId: ID, clientGeneration: 1 },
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

function withAsset(asset: Partial<AssetDetailPayload['asset']>): AssetDetailPayload {
  const data = everyTabPayload();
  data.asset = { ...data.asset, ...asset };
  return data;
}

describe.each([
  { who: 'a view-only member', access: { workspaceRole: 'viewer' } as const },
  { who: 'a backup preview', access: { workspaceRole: 'owner', backupPreview: true } as const },
])('the stage buttons for $who', ({ access }) => {
  it('disables Archive product…, Restore and Begin monitoring and sends no write', async () => {
    const { renderAs, writes } = hosted(access);
    const monitored = withAsset({ status: 'live', storedStatus: 'live' });
    const archive = renderAs(<ArchiveCard asset={monitored.asset} timeline={monitored.annotations} />);
    const archiveButton = screen.getByRole('button', { name: 'Archive product…' });
    expect(archiveButton).toBeDisabled();
    fireEvent.click(archiveButton);
    expect(document.querySelector('[data-archive-confirm]')).toBeNull();
    archive.unmount();

    const retired = withAsset({ status: 'retired', storedStatus: 'retired' });
    const restore = renderAs(<AssetSettingsPanel data={retired} nowMs={Date.parse(retired.generatedAt)} />);
    const restoreButton = await screen.findByRole('button', { name: 'Restore' });
    expect(restoreButton).toBeDisabled();
    fireEvent.click(restoreButton);
    restore.unmount();

    const held = withAsset({ status: 'pre-launch', storedStatus: 'pre-launch' });
    renderAs(<AssetSettingsPanel data={held} nowMs={Date.parse(held.generatedAt)} />);
    const begin = await screen.findByRole('button', { name: 'Begin monitoring' });
    expect(begin).toBeDisabled();
    fireEvent.click(begin);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Begin monitoring' })).toBeDisabled());
    expect(writes()).toEqual([]);
  });
});
