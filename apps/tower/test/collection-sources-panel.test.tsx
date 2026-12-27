import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { COLLECTION_SOURCES_PATH, type CollectionSource, type CollectionSourceChange } from '@noticeos/contract/collection-sources';
import type { ApiTransport } from '@/lib/api';
import { BrowserRuntimeProvider, type BrowserContextValue } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { CollectionSourcesPanel } from '@/routes/settings/CollectionSourcesPanel';

const id = '11111111-1111-4111-8111-111111111111';
const owned: ReturnType<typeof createBrowserRuntime>[] = [];
afterEach(() => { owned.splice(0).forEach(value => value.retire()); });

function mount(fetch: ApiTransport, workspaceRole: BrowserContextValue['workspaceRole'] = 'owner') {
  const runtime = createBrowserRuntime({ mode: 'hosted', principalId: id, sessionId: id, workspaceId: id, clientGeneration: 1 },
    { origin: window.location.origin, fetch, sendAnswer: async () => {} });
  owned.push(runtime);
  return render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'East', workspaceRole }}>
    <QueryClientProvider client={runtime.queries}><CollectionSourcesPanel /></QueryClientProvider>
  </BrowserRuntimeProvider>);
}
/** One workspace's switches, kept as the server keeps them. */
function server(refuse?: () => Response) {
  const state = { version: 0, off: [] as string[] }, changes: CollectionSourceChange[] = [];
  const source = (sourceId: string, label: string, allowed = true): CollectionSource =>
    ({ id: sourceId, label, jobs: [label + ' archives'], on: !state.off.includes(sourceId), allowed });
  const answer = () => Response.json({ version: state.version, sources: [source('google', 'Google'), source('new-source', 'New source'), source('dataforseo', 'DataForSEO', false)] });
  const fetch = vi.fn<ApiTransport>(async (input, init) => {
    expect(new URL(String(input), window.location.origin).pathname).toBe(COLLECTION_SOURCES_PATH);
    if (init?.method !== 'POST') return answer();
    const change = JSON.parse(String(init.body)) as CollectionSourceChange;
    changes.push(change);
    if (refuse) return refuse();
    state.version++;
    state.off = change.on ? state.off.filter(item => item !== change.source) : [...state.off, change.source];
    return answer();
  });
  return { fetch, changes, state };
}

it('an owner switches a source off, and Undo switches it on again from the saved version', async () => {
  const { fetch, changes } = server();
  mount(fetch);
  const google = await screen.findByRole('switch', { name: 'Google' });
  expect(google).toBeChecked();
  fireEvent.click(google);
  fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
  await vi.waitFor(() => expect(changes).toHaveLength(2));
  expect(changes).toEqual([{ source: 'google', on: false, expect: 0 }, { source: 'google', on: true, expect: 1 }]);
  await vi.waitFor(() => expect(screen.getByRole('switch', { name: 'Google' })).toBeChecked());
});

it('every source the server lists has a switch, unless this server does not collect from it', async () => {
  mount(server().fetch);
  expect(await screen.findByRole('switch', { name: 'New source' })).toBeEnabled();
  expect(screen.getAllByRole('switch')).toHaveLength(2);
  expect(within(screen.getByText('DataForSEO').closest('li')!).getByText('Not available on this server')).toBeInTheDocument();
});

it.each(['operator', 'viewer'] as const)('the %s role reads the choices and has no switch', async role => {
  const { fetch, state } = server();
  state.off.push('google');
  mount(fetch, role);
  expect(within((await screen.findByText('Google')).closest('li')!).getByText('Off')).toBeInTheDocument();
  expect(screen.queryByRole('switch')).toBeNull();
});

it('a change someone else made first is shown, and the refused one says so', async () => {
  const shared = server(() => Response.json({ error: 'collection_sources_changed' }, { status: 409 }));
  mount(shared.fetch);
  const google = await screen.findByRole('switch', { name: 'Google' });
  Object.assign(shared.state, { version: 4, off: ['new-source'] });
  fireEvent.click(google);
  expect(await screen.findByRole('alert')).toHaveTextContent('Someone else changed these');
  await vi.waitFor(() => expect(screen.getByRole('switch', { name: 'New source' })).not.toBeChecked());
  expect(screen.getByRole('switch', { name: 'Google' })).toBeChecked();
});
