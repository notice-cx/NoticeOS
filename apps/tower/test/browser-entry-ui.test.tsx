import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { createBrowserRouter } from 'react-router-dom';
import { BrowserEntry } from '@/BrowserEntry';
import { CloudWelcome } from '@/CloudWelcome';
import { WorkspaceDataStatus } from '@/components/DemoViewerStatus';
import { captureBrowserLanding, createBrowserEntry } from '@/lib/browser-entry';
import type { BrowserEntry as Entry } from '@/lib/browser-entry';
import type { ApiTransport } from '@/lib/api';
import { createAppRelease } from '@/lib/app-release';
import { APP_RELEASE_HEADER } from '../shared/app-release';

const records = vi.hoisted(() => ({ routers: [] as { router: ReturnType<typeof createBrowserRouter>; disposed: ReturnType<typeof vi.spyOn> }[] }));
vi.mock('@/App', async () => {
  const { createBrowserRouter } = await import('react-router-dom');
  return { createTowerRouter() {
    const router = createBrowserRouter([{ path: '*', element: <><WorkspaceDataStatus /><span>Owned screen</span></> }]);
    const disposed = vi.spyOn(router, 'dispose'); records.routers.push({ router, disposed }); return router;
  } };
});
const id = '11111111-1111-4111-8111-111111111111';
afterEach(() => {
  for (const { router } of records.routers.splice(0)) router.dispose();
  window.history.replaceState(null, '', '/'); vi.restoreAllMocks();
});
it('StrictMode disposes every abandoned controller/request/router without weakening replay checks', async () => {
  const controllers: Entry[] = []; const signals: AbortSignal[] = [];
  let release!: (response: Response) => void; let reads = 0;
  const fetch: ApiTransport = async (_input, init) => {
    signals.push(init!.signal!);
    if (++reads === 1) return new Promise(resolve => { release = resolve; });
    return Response.json({ mode: 'standalone' });
  };
  const landing = captureBrowserLanding(window);
  const factory = () => { const value = createBrowserEntry({ origin: window.location.origin, page: window, fetch, landing }); controllers.push(value); return value; };
  const rendered = render(<StrictMode><BrowserEntry createEntry={factory} /></StrictMode>);
  await screen.findByText('Owned screen');
  expect(controllers).toHaveLength(2); expect(signals[0]?.aborted).toBe(true);
  release(Response.json({ mode: 'standalone' }));
  await waitFor(() => expect(controllers[0]?.snapshot().runtime).toBeNull());
  expect(records.routers).toHaveLength(2);
  expect(records.routers[0]?.disposed).toHaveBeenCalledTimes(1);
  expect(records.routers[1]?.disposed).not.toHaveBeenCalled();
  rendered.unmount();
  expect(records.routers[1]?.disposed).toHaveBeenCalledTimes(1);
  expect(controllers[1]?.snapshot().runtime?.guard(() => true)()).toBeUndefined();
});
it('StrictMode preserves captured enrollment after fragment removal and first effect cleanup', async () => {
  window.history.replaceState(null, '', `/sign-in#invitation=${id}`);
  const landing = captureBrowserLanding(window);
  expect(window.location.hash).toBe('');
  const controllers: Entry[] = [];
  const factory = () => {
    const value = createBrowserEntry({ origin: window.location.origin, page: window, landing,
      fetch: async () => Response.json({ mode: 'hosted', session: null, workspaces: [], selectedWorkspace: null, nextCursor: null }),
    }); controllers.push(value); return value;
  };
  const rendered = render(<StrictMode><BrowserEntry createEntry={factory} /></StrictMode>);
  await screen.findByRole('button', { name: 'Send code' });
  expect(controllers).toHaveLength(2);
  expect(controllers[1]?.enrollment).toEqual({ kind: 'invitation', id });
  expect(window.location.hash).toBe(''); rendered.unmount();
});
it('keeps the demo behind a workspace link when the host has no member access', () => {
  const preview = render(<CloudWelcome />);
  try {
    expect(screen.getByRole('link')).toHaveAttribute('href', '/demo');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(window.location.pathname).toBe('/');
  } finally { preview.unmount(); }
});
it('keeps member sign-in and the public demo separate on the Cloud welcome', async () => {
  const marker = document.createElement('meta');
  marker.name = 'notice-cloud';
  marker.content = 'demo';
  document.head.append(marker);
  const create = () => createBrowserEntry({
    origin: window.location.origin, page: window, landing: { kind: 'none' },
    fetch: async () => Response.json({ mode: 'hosted', session: null, workspaces: [], selectedWorkspace: null, nextCursor: null }),
  });
  const view = render(<BrowserEntry createEntry={create} />);
  try {
    expect(await screen.findByRole('textbox')).toBe(screen.getByLabelText('Email *'));
    expect(screen.getByRole('link')).toHaveAttribute('href', '/demo');
    expect(window.location.pathname).toBe('/');
  } finally { view.unmount(); marker.remove(); }
});
it('takes an address a text replacement fills in, and asks for no code without a whole address', async () => {
  const asked: unknown[] = [];
  const fetch: ApiTransport = async (_input, init) => {
    if (init?.method === 'POST') { asked.push(JSON.parse(String(init.body))); return new Response(null, { status: 204 }); }
    return Response.json({ mode: 'hosted', session: null, workspaces: [], selectedWorkspace: null, nextCursor: null });
  };
  const create = () => createBrowserEntry({ origin: window.location.origin, page: window, landing: { kind: 'none' }, fetch });
  const view = render(<BrowserEntry createEntry={create} />);
  try {
    const send = await screen.findByRole('button', { name: 'Send code' });
    const field = screen.getByLabelText<HTMLInputElement>('Email *');
    // Browsers switch text replacement off in a field of type email, whatever its attributes say.
    expect(field.type).toBe('text');
    expect(field).not.toHaveAttribute('autocorrect');
    expect(field).not.toHaveAttribute('spellcheck');
    expect(field).toBeRequired();
    expect(field).toHaveAttribute('autocomplete', 'email');
    expect(field).toHaveAttribute('inputmode', 'email');
    for (const value of ['', '@@', 'reader', 'reader@example', 'reader@example.com other']) {
      fireEvent.change(field, { target: { value } });
      expect(field.checkValidity(), value).toBe(false);
      fireEvent.click(send);
    }
    expect(asked).toEqual([]);
    // The space that sets off the replacement stays behind it.
    fireEvent.change(field, { target: { value: 'reader@example.com ' } });
    fireEvent.click(send);
    await screen.findByLabelText('Email code *');
    expect(asked).toEqual([expect.objectContaining({ email: 'reader@example.com' })]);
  } finally { view.unmount(); }
});
it('focuses the code, selects a refused value and clears it when changing email', async () => {
  const fetch: ApiTransport = async (_input, init) => {
    if (init?.method === 'POST') return new Response(null, { status: String(init.body).includes('"otp"') ? 400 : 204 });
    return Response.json({ mode: 'hosted', session: null, workspaces: [], selectedWorkspace: null, nextCursor: null });
  };
  const create = () => createBrowserEntry({ origin: window.location.origin, page: window, landing: { kind: 'none' }, fetch });
  const view = render(<BrowserEntry createEntry={create} />);
  try {
    const send = await screen.findByRole('button', { name: 'Send code' });
    fireEvent.change(screen.getByLabelText('Email *'), { target: { value: 'reader@example.com' } });
    fireEvent.click(send);
    const code = await screen.findByLabelText<HTMLInputElement>('Email code *');
    await waitFor(() => expect(code).toHaveFocus());
    fireEvent.change(code, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect([code.selectionStart, code.selectionEnd]).toEqual([0, 6]));
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    expect(screen.getByLabelText('Email *')).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    expect(await screen.findByLabelText('Email code *')).toHaveValue('');
  } finally { view.unmount(); }
});
it.each([true, undefined] as const)('shows backup status only when the verified hosted session carries it (%s)', async backup => {
  const workspace = { workspaceId: id, displayName: 'Fixture owner workspace', status: 'active', role: 'owner' };
  const bootstrap = { mode: 'hosted', session: { principalId: id, sessionId: id, expiresAt: '2099-01-01T00:00:00.000Z' },
    workspaces: [workspace], selectedWorkspace: workspace, nextCursor: null,
    ...(backup ? { backupPreview: true } : {}) };
  const create = () => createBrowserEntry({ origin: window.location.origin, page: window, landing: { kind: 'none' },
    fetch: async () => Response.json(bootstrap) });
  const rendered = render(<BrowserEntry createEntry={create} />);
  try {
    await screen.findByText('Owned screen');
    const banner = screen.queryByText('Read-only backup');
    if (backup) expect(banner).toBeVisible();
    else expect(banner).toBeNull();
  } finally { rendered.unmount(); }
});
it('identifies a session compatibility refusal as an app update rather than a missing workspace', async () => {
  const release = 'a'.repeat(64), updated = 'b'.repeat(64);
  const fetch: ApiTransport = async input => String(input) === '/api/app-release'
    ? Response.json({ release }, { headers: { [APP_RELEASE_HEADER]: release } })
    : Response.json({ error: 'app_release_changed' }, { status: 409, headers: { [APP_RELEASE_HEADER]: updated } });
  let entry!: Entry;
  const factory = () => entry = createBrowserEntry({ origin: window.location.origin, page: window, fetch,
    landing: { kind: 'none' }, appRelease: createAppRelease(fetch, release) });
  const view = render(<BrowserEntry createEntry={factory} />);
  try {
    await screen.findByText('Waiting for app update…');
    expect(screen.queryByText('Workspace unavailable')).toBeNull();
    expect(screen.getByRole('link', { name: 'Open app in new tab' })).toBeVisible();
    expect(entry.snapshot().runtime).toBeNull();
  } finally { view.unmount(); }
});
