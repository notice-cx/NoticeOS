import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { CUSTOMER_WORKSPACES_PATH, type CustomerWorkspace } from '@noticeos/contract/customer-workspaces';
import type { ApiTransport } from '@/lib/api';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { decodeBrowserSession } from '@/lib/browser-session';
import { CustomerWorkspacesSection } from '@/routes/settings/CustomerWorkspacesSection';

const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const base: CustomerWorkspace = { workspaceId: other, address: 'south', displayName: 'South Studio', status: 'active', owner: 'invited',
  createdAt: '2026-10-01T00:00:00.000Z', email: 'owner@example.test', expiresAt: '2026-10-07T00:00:00.000Z', sentAt: '2026-10-01T00:00:00.000Z' };
const owned: ReturnType<typeof createBrowserRuntime>[] = [];
afterEach(() => { owned.splice(0).forEach(value => value.retire()); });

function mount(fetch: ApiTransport, installationOperator?: true) {
  const runtime = createBrowserRuntime({ mode: 'hosted', principalId: id, sessionId: id, workspaceId: id, clientGeneration: 1 },
    { origin: window.location.origin, fetch, sendAnswer: async () => {} });
  owned.push(runtime);
  return render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: 'East', workspaceRole: 'owner', installationOperator }}>
    <QueryClientProvider client={runtime.queries}><CustomerWorkspacesSection /></QueryClientProvider>
  </BrowserRuntimeProvider>);
}
/** A server that lists `rows` and answers every other command with `answer`. */
function server(rows: CustomerWorkspace[], answer: () => Response = () => Response.json({ ok: true, workspaceId: other })) {
  const commands: Record<string, unknown>[] = [];
  const fetch = vi.fn<ApiTransport>(async (input, init) => {
    expect(new URL(String(input)).pathname).toBe(CUSTOMER_WORKSPACES_PATH);
    const command = JSON.parse(String(init?.body));
    if (command.kind === 'list') return Response.json({ ok: true, workspaces: rows, more: false });
    commands.push(command);
    return answer();
  });
  return { fetch, commands };
}
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

it('a workspace owner who is not the operator sees nothing and asks nothing', () => {
  const { fetch } = server([]);
  const { container } = mount(fetch);
  expect(container).toBeEmptyDOMElement();
  expect(fetch).not.toHaveBeenCalled();
});

it('the session says who the operator is, and never for someone signed out', () => {
  const hosted = { mode: 'hosted', session: { principalId: id, sessionId: id, expiresAt: '2030-01-01T00:00:00.000Z' }, workspaces: [], nextCursor: null, selectedWorkspace: null };
  expect(decodeBrowserSession(hosted)).not.toHaveProperty('installationOperator');
  expect(decodeBrowserSession({ ...hosted, installationOperator: true })).toHaveProperty('installationOperator', true);
  expect(() => decodeBrowserSession({ ...hosted, installationOperator: 'yes' })).toThrow();
  expect(() => decodeBrowserSession({ ...hosted, session: null, installationOperator: true })).toThrow();
});

it('creates a workspace with an address suggested from its name', async () => {
  const { fetch, commands } = server([base]);
  mount(fetch, true);
  await screen.findByText('South Studio');
  type('Name *', 'Café Nord & Co. ');
  expect(screen.getByLabelText('Address *')).toHaveValue('cafe-nord-co');
  type('Address *', 'Nord');
  expect(screen.getByLabelText('Address *')).toBeInvalid();
  expect(screen.getByRole('button', { name: 'Create and invite' })).toBeDisabled();
  type('Address *', 'nord');
  type('Owner’s email *', ' nord@example.test ');
  fireEvent.click(screen.getByRole('button', { name: 'Create and invite' }));
  expect(await screen.findByText('Created. The invitation was sent to nord@example.test.')).toBeVisible();
  expect(commands).toEqual([{ kind: 'create', address: 'nord', displayName: 'Café Nord & Co.', email: 'nord@example.test' }]);
  expect(screen.getByLabelText('Name *')).toHaveValue('');
});

it.each([
  ['address_taken', 409, /Choose a different address/u],
  ['delivery_failed', 503, /saved, but the invitation email was not sent/u],
  ['update_required', 503, /Nothing was created/u],
])('%s keeps what was typed and reads the list again', async (code, status, message) => {
  const { fetch } = server([], () => Response.json({ ok: false, code }, { status }));
  mount(fetch, true);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  type('Name *', 'Nord');
  type('Owner’s email *', 'nord@example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Create and invite' }));
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.getByLabelText('Owner’s email *')).toHaveValue('nord@example.test');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
});

it('an answer that never came is not called a failure to create', async () => {
  const { fetch } = server([], () => { throw new TypeError('network'); });
  mount(fetch, true);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  type('Name *', 'Nord');
  type('Owner’s email *', 'nord@example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Create and invite' }));
  expect(await screen.findByText(/did not answer.*nothing is created twice/u)).toBeVisible();
});

it('each state says what happened and offers only what can follow', async () => {
  const row = (owner: CustomerWorkspace['owner'], extra: Partial<CustomerWorkspace> = {}): CustomerWorkspace =>
    ({ ...base, owner, displayName: owner, workspaceId: base.workspaceId.replace(/^2{8}/u, String(rows.length).padStart(8, '0')), ...extra });
  const rows: CustomerWorkspace[] = [];
  for (const owner of ['joined', 'invited', 'unsent', 'expired', 'canceled', 'none', 'other'] as const) rows.push(row(owner));
  rows.push(row('expired', { displayName: 'closed', status: 'suspended' }));
  const { fetch, commands } = server(rows);
  mount(fetch, true);
  const actions = async (name: string) => within(await screen.findByRole('listitem', { name })).queryAllByRole('button').map(button => button.textContent);
  expect(await actions('joined')).toEqual([]);
  expect(await actions('invited')).toEqual(['Send again', 'Cancel invitation']);
  expect(await actions('unsent')).toEqual(['Send invitation', 'Cancel invitation']);
  for (const name of ['expired', 'canceled', 'none']) expect(await actions(name)).toEqual(['New invitation']);
  for (const name of ['other', 'closed']) expect(await actions(name)).toEqual([]);

  const expired = within(screen.getByRole('listitem', { name: 'expired' }));
  expect(expired.getByText('Invitation expired')).toBeVisible();
  fireEvent.click(expired.getByRole('button', { name: 'New invitation' }));
  fireEvent.change(expired.getByLabelText('Owner’s email *'), { target: { value: 'right@example.test' } });
  fireEvent.click(expired.getByRole('button', { name: 'Send new invitation' }));
  expect(await screen.findByText('A new invitation to expired was sent to right@example.test.')).toBeVisible();

  const invited = within(screen.getByRole('listitem', { name: 'invited' }));
  fireEvent.click(invited.getByRole('button', { name: 'Cancel invitation' }));
  fireEvent.click(invited.getByRole('button', { name: 'Confirm cancellation' }));
  expect(await screen.findByText('The invitation to invited was canceled.')).toBeVisible();
  expect(commands.map(({ kind, email }) => [kind, email])).toEqual([['invite', 'right@example.test'], ['cancel', undefined]]);
});

it('a refused list says so instead of showing none', async () => {
  mount(vi.fn<ApiTransport>(async () => Response.json({ ok: false }, { status: 403 })), true);
  expect(await screen.findByText("Couldn't load customer workspaces")).toBeVisible();
  expect(screen.queryByText('Customer workspaces')).toBeNull();
});
