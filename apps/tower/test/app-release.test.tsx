import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState, useSyncExternalStore } from 'react';
import { act, fireEvent, render, screen } from './render';
import { APP_RELEASE_HEADER, withAppRelease } from '../shared/app-release';
import { createAppRelease, AppReleaseError } from '@/lib/app-release';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { createBrowserEntry } from '@/lib/browser-entry';
import { AppUpdateNotice } from '@/BrowserEntry';
import { tabSelectionKey } from '@/lib/browser-session';
import { WORKSPACE_SELECTION_HEADER } from '../../../scripts/browser-request-policy.mjs';
import { BrowserRuntimeProvider, useOwnerPreferences } from '@/lib/browser-context';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const origin = 'https://desk.example';
const owned: Array<() => void> = [];
const response = (release: string | null, body: unknown = {}) => Response.json(body,
  { headers: release === null ? {} : { [APP_RELEASE_HEADER]: release } });
afterEach(() => { for (const close of owned.splice(0)) close(); sessionStorage.clear(); localStorage.clear(); vi.restoreAllMocks(); });
const principalId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const workspaceId = '33333333-3333-4333-8333-333333333333';
const workspace = { workspaceId, displayName: 'Workspace', role: 'owner', status: 'active' };
const facts = (selected: string | null = null, cursor: string | null = null) => ({ mode: 'hosted',
  session: { principalId, sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString() },
  workspaces: [workspace], selectedWorkspace: selected ? workspace : null, nextCursor: cursor });
function Draft() {
  const [value, setValue] = useState('synthetic-unsaved');
  const preferences = useOwnerPreferences();
  return <><span data-owned-preference>{preferences.read('columns') ?? 'none'}</span>
    <input aria-label="Owned draft" value={value} onChange={event => setValue(event.target.value)} /></>;
}
function OwnedView({ entry }: { entry: ReturnType<typeof createBrowserEntry> }) {
  const state = useSyncExternalStore(entry.subscribe, entry.snapshot);
  return <><AppUpdateNotice release={entry.appRelease} />{state.runtime ?
    <BrowserRuntimeProvider key={state.runtime.ownerKey} value={{ runtime: state.runtime, workspaceLabel: null }}><Draft /></BrowserRuntimeProvider> : null}</>;
}

describe('server-owned app compatibility', () => {
  it.each(['GET', 'POST', 'PUT', 'DELETE'])('refuses a changed %s before any route effect', async (method) => {
    const route = vi.fn(async () => response('caller-value'));
    const reply = await withAppRelease(new Request(`${origin}/api/ga4/realtime`, {
      method, headers: { [APP_RELEASE_HEADER]: A },
    }), route, B);
    expect(reply.status).toBe(409);
    expect(reply.headers.get(APP_RELEASE_HEADER)).toBe(B);
    expect(route).not.toHaveBeenCalled();
  });

  it.each([A, null])('allows compatible or headerless clients without granting route authority: %s', async (client) => {
    const route = vi.fn(async () => new Response('denied', { status: 403, headers: { [APP_RELEASE_HEADER]: B } }));
    const reply = await withAppRelease(new Request(`${origin}/api/settings`, {
      headers: client === null ? {} : { [APP_RELEASE_HEADER]: client },
    }), route, A);
    expect(route).toHaveBeenCalledOnce();
    expect(reply.status).toBe(403);
    expect(await reply.text()).toBe('denied');
    expect(reply.headers.get(APP_RELEASE_HEADER)).toBe(A);
  });

  it('answers its metadata probe without entering auth, tenancy, or data routes', async () => {
    const route = vi.fn(async () => response(A));
    const reply = await withAppRelease(new Request(`${origin}/api/app-release`), route, A);
    expect(await reply.json()).toEqual({ release: A });
    expect(route).not.toHaveBeenCalled();
  });

  it('refuses malformed metadata and covers visit-prefixed demo APIs', async () => {
    const route = vi.fn(async () => response(A));
    const reply = await withAppRelease(new Request(`${origin}/visit/${'a'.repeat(32)}/api/config`, {
      headers: { [APP_RELEASE_HEADER]: 'not-a-version' },
    }), route, A);
    expect(reply.status).toBe(409);
    expect(route).not.toHaveBeenCalled();
  });
});

describe('an old browser document', () => {
  it('waits for agreeing server versions instead of reloading a split session and release lane', async () => {
    const prior = window.location.href;
    window.history.replaceState(null, '', '/wall');
    vi.useFakeTimers();
    try {
      let metadata = A;
      const release = createAppRelease(async (input, init) => String(input) === '/api/app-release'
        ? response(metadata) : new Headers(init?.headers).get(APP_RELEASE_HEADER) === B
          ? response(B, { mode: 'standalone' }) : Response.json({ error: 'app_release_changed' }, {
            status: 409, headers: { [APP_RELEASE_HEADER]: B },
          }), A);
      const reload = vi.fn();
      const view = render(<AppUpdateNotice release={release} reload={reload} />);
      await act(async () => { await expect(release.fetch('/api/session')).rejects.toBeInstanceOf(AppReleaseError); });
      await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
      expect(reload).not.toHaveBeenCalled();
      metadata = B;
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(reload).toHaveBeenCalledOnce();
      await expect(release.fetch('/api/settings', { method: 'PUT' })).rejects.toBeInstanceOf(AppReleaseError);
      view.unmount();
    } finally { vi.useRealTimers(); window.history.replaceState(null, '', prior); }
  });
  it('recovers when deployment advances beyond the first refused version and waits while current lanes disagree', async () => {
    const C = 'c'.repeat(64);
    let metadata = C, worker = B;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/app-release') return response(metadata);
      const compatible = new Headers(init?.headers).get(APP_RELEASE_HEADER) === worker;
      return Response.json(compatible ? { mode: 'standalone' } : { error: 'app_release_changed' }, {
        status: compatible ? 200 : 409, headers: { [APP_RELEASE_HEADER]: worker },
      });
    });
    const release = createAppRelease(fetch, A);
    await expect(release.fetch('/api/session')).rejects.toBeInstanceOf(AppReleaseError);
    expect(await release.displayRecovery()).toBe(null);
    worker = C;
    expect(await release.displayRecovery()).toBe('reload');
    await expect(release.fetch('/api/settings', { method: 'PUT' })).rejects.toBeInstanceOf(AppReleaseError);
    expect(fetch.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true);
  });
  it('bounds automatic reloads across document lifetimes and stops after three failed updates', async () => {
    const prior = window.location.href;
    window.history.replaceState(null, '', '/wall');
    vi.useFakeTimers();
    try {
      const reload = vi.fn();
      const first = createAppRelease(async () => response(B), A);
      const firstView = render(<AppUpdateNotice release={first} reload={reload} />);
      await act(async () => { await expect(first.check()).rejects.toBeInstanceOf(AppReleaseError); });
      expect(reload).toHaveBeenCalledOnce();
      firstView.unmount();
      const next = createAppRelease(async () => response(B), A);
      const nextView = render(<AppUpdateNotice release={next} reload={reload} />);
      await act(async () => { await expect(next.check()).rejects.toBeInstanceOf(AppReleaseError); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(reload).toHaveBeenCalledOnce();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(reload).toHaveBeenCalledTimes(2);
      nextView.unmount();
      const third = createAppRelease(async () => response(B), A);
      const thirdView = render(<AppUpdateNotice release={third} reload={reload} />);
      await act(async () => { await expect(third.check()).rejects.toBeInstanceOf(AppReleaseError); });
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(reload).toHaveBeenCalledTimes(3);
      thirdView.unmount();
      const exhausted = createAppRelease(async () => response(B), A);
      const exhaustedView = render(<AppUpdateNotice release={exhausted} reload={reload} />);
      await act(async () => { await expect(exhausted.check()).rejects.toBeInstanceOf(AppReleaseError); });
      await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
      expect(reload).toHaveBeenCalledTimes(3);
      exhaustedView.unmount();
    } finally { vi.useRealTimers(); window.history.replaceState(null, '', prior); }
  });
  it.each(['/wall', '/settings/tv-dashboard', '/integrations'])('reloads only the read-only display after an observed deployment: %s', async pathname => {
    const prior = window.location.href;
    window.history.replaceState(null, '', pathname);
    try {
      let server = A;
      const release = createAppRelease(async () => response(server), A);
      const reload = vi.fn();
      const view = render(<AppUpdateNotice release={release} reload={reload} />);
      expect(reload).not.toHaveBeenCalled();
      server = B;
      await act(async () => { await expect(release.check()).rejects.toBeInstanceOf(AppReleaseError); });
      expect(reload).toHaveBeenCalledTimes(pathname === '/wall' ? 1 : 0);
      view.rerender(<AppUpdateNotice release={release} reload={() => reload()} />);
      expect(reload).toHaveBeenCalledTimes(pathname === '/wall' ? 1 : 0);
    } finally { window.history.replaceState(null, '', prior); }
  });
  it('keeps the display open when release metadata is unavailable', async () => {
    const prior = window.location.href;
    window.history.replaceState(null, '', '/wall');
    try {
      const release = createAppRelease(async () => response(null), A);
      const reload = vi.fn();
      render(<AppUpdateNotice release={release} reload={reload} />);
      await act(async () => { await expect(release.check()).rejects.toBeInstanceOf(AppReleaseError); });
      expect(reload).not.toHaveBeenCalled();
    } finally { window.history.replaceState(null, '', prior); }
  });
  it('recovers an unattended display after a headerless outage without reopening API writes', async () => {
    const prior = window.location.href;
    window.history.replaceState(null, '', '/wall');
    vi.useFakeTimers();
    try {
      let server: string | null = null;
      const release = createAppRelease(async () => response(server), A);
      const reload = vi.fn();
      const view = render(<AppUpdateNotice release={release} reload={reload} />);
      await act(async () => { await expect(release.check()).rejects.toBeInstanceOf(AppReleaseError); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(reload).not.toHaveBeenCalled();
      server = A;
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(reload).not.toHaveBeenCalled();
      expect(release.snapshot()).toBe('read-only');
      expect((await release.fetch('/api/wall')).ok).toBe(true);
      server = B;
      await act(async () => { await expect(release.fetch('/api/wall')).rejects.toBeInstanceOf(AppReleaseError); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(reload).toHaveBeenCalledOnce();
      await expect(release.fetch('/api/settings', { method: 'PUT' })).rejects.toBeInstanceOf(AppReleaseError);
      view.unmount();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reload).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); window.history.replaceState(null, '', prior); }
  });
  it.each(['/wall', '/settings/tv-dashboard', '/health'])('resumes verified same-release reads only on the display: %s', async pathname => {
    const prior = window.location.href;
    window.history.replaceState(null, '', pathname);
    vi.useFakeTimers();
    try {
      let server: string | null = A;
      const fetch = vi.fn(async () => response(server, { mode: 'standalone' }));
      const release = createAppRelease(fetch, A);
      const entry = createBrowserEntry({ origin, fetch, page: window, landing: { kind: 'none' }, appRelease: release });
      owned.push(entry.dispose);
      await entry.refresh();
      const runtime = entry.snapshot().runtime!;
      runtime.queries.setQueryData(['wall'], { retained: true });
      const reload = vi.fn(), resumed = vi.fn();
      const view = render(<><input aria-label="Kept draft" defaultValue="synthetic" /><AppUpdateNotice release={release} reload={reload} onReadRecovery={resumed} /></>);
      const draft = screen.getByLabelText('Kept draft');
      server = null;
      await act(async () => { await expect(release.fetch('/api/wall')).rejects.toBeInstanceOf(AppReleaseError); });
      server = A;
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(reload).not.toHaveBeenCalled();
      expect(release.snapshot()).toBe(pathname === '/wall' ? 'read-only' : 'unavailable');
      expect(resumed).toHaveBeenCalledTimes(pathname === '/wall' ? 1 : 0);
      expect(entry.snapshot().runtime).toBe(runtime);
      expect(runtime.queries.getQueryData(['wall'])).toEqual({ retained: true });
      expect(screen.getByLabelText('Kept draft')).toBe(draft);
      expect(draft).toHaveValue('synthetic');
      const calls = fetch.mock.calls.length;
      await expect(release.fetch('/api/settings', { method: 'PUT' })).rejects.toBeInstanceOf(AppReleaseError);
      expect(fetch).toHaveBeenCalledTimes(calls);
      view.unmount();
    } finally { vi.useRealTimers(); window.history.replaceState(null, '', prior); }
  });
  it('requires successful agreeing session metadata and rejects aborted recovery', async () => {
    let server: string | null = null, session: string | null = null, status = 200;
    const release = createAppRelease(async input => String(input) === '/api/session'
      ? new Response('{}', { status, headers: session ? { [APP_RELEASE_HEADER]: session } : {} }) : response(server), A);
    await expect(release.check()).rejects.toBeInstanceOf(AppReleaseError);
    server = A;
    expect(await release.displayRecovery()).toBeNull();
    session = A; status = 401;
    expect(await release.displayRecovery()).toBeNull();
    status = 200;
    expect(await release.displayRecovery(AbortSignal.abort())).toBeNull();
    expect(release.snapshot()).toBe('unavailable');
    expect(await release.displayRecovery()).toBe('resume');
    expect(() => release.assertCurrent()).toThrow(AppReleaseError);
  });
  it('never resumes the old release once either recovery lane has observed a different one', async () => {
    let metadata: string | null = null, session = B;
    const release = createAppRelease(async input => response(String(input) === '/api/session' ? session : metadata), A);
    await expect(release.check()).rejects.toBeInstanceOf(AppReleaseError);
    metadata = A;
    expect(await release.displayRecovery()).toBeNull();
    session = A;
    expect(await release.displayRecovery()).toBeNull();
    expect(release.snapshot()).toBe('unavailable');
    metadata = B; session = B;
    expect(await release.displayRecovery()).toBe('reload');
  });
  it('rejects a pre-outage read even after same-release reads resume', async () => {
    let finish!: (response: Response) => void;
    let server: string | null = null;
    const release = createAppRelease(async input => String(input) === '/api/slow'
      ? new Promise<Response>(resolve => { finish = resolve; }) : response(server), A);
    const slow = release.fetch('/api/slow');
    await expect(release.check()).rejects.toBeInstanceOf(AppReleaseError);
    server = A;
    expect(await release.displayRecovery()).toBe('resume');
    finish(response(A));
    await expect(slow).rejects.toBeInstanceOf(AppReleaseError);
    expect((await release.fetch('/api/wall')).ok).toBe(true);
  });
  it('resumes typed reads while rejecting delayed pre-outage completions and every new write', async () => {
    let server: string | null = A;
    let finish!: (value: unknown) => void;
    let hold = true;
    const fetch = vi.fn<typeof globalThis.fetch>(async input => {
      const reply = response(server, { workflows: [] });
      if (hold && String(input).endsWith('/api/workflows')) vi.spyOn(reply, 'json').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      return reply;
    });
    const release = createAppRelease(fetch, A);
    const runtime = createBrowserRuntime({ mode: 'standalone', clientGeneration: 1 }, { origin, fetch, appRelease: release, sendAnswer: async () => {} });
    owned.push(runtime.retire);
    const earlier = runtime.api.fetchWorkflows();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    server = null;
    await expect(release.check()).rejects.toBeInstanceOf(AppReleaseError);
    server = A;
    expect(await release.displayRecovery()).toBe('resume');
    finish({ workflows: [] });
    await expect(earlier).rejects.toBeInstanceOf(AppReleaseError);
    hold = false;
    await expect(runtime.api.fetchWorkflows()).resolves.toEqual({ workflows: [] });
    const calls = fetch.mock.calls.length;
    await expect(runtime.api.runLocalJob('backup')).rejects.toBeInstanceOf(AppReleaseError);
    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(fetch.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
  });
  it('completes a same-release metadata check even when body cleanup stalls', async () => {
    let finish!: () => void;
    const canceled = new Promise<void>(resolve => { finish = resolve; });
    const release = createAppRelease(async () => new Response(new ReadableStream({ cancel: () => canceled }), {
      headers: { [APP_RELEASE_HEADER]: A },
    }), A);
    try { await release.check(); expect(release.snapshot()).toBe('current'); }
    finally { finish(); }
  });
  it('latches refusal before an unread body finishes cancellation', async () => {
    let finish!: () => void;
    const canceled = new Promise<void>(resolve => { finish = resolve; });
    const fetch = vi.fn(async () => new Response(new ReadableStream({ cancel: () => canceled }), {
      headers: { [APP_RELEASE_HEADER]: B },
    }));
    const release = createAppRelease(fetch, A);
    try {
      await expect(release.fetch('/api/settings')).rejects.toBeInstanceOf(AppReleaseError);
      expect(release.snapshot()).toBe('changed');
      await expect(release.fetch('/api/config', { method: 'PUT' })).rejects.toBeInstanceOf(AppReleaseError);
      expect(fetch).toHaveBeenCalledOnce();
    } finally { finish(); }
  });

  it.each([null, 'malformed', B])('rejects an unread %s response and stops later requests without retry', async (server) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response(server, { amount: 123 }));
    const release = createAppRelease(fetch, A);
    await expect(release.fetch('/api/financials')).rejects.toBeInstanceOf(AppReleaseError);
    expect(release.snapshot()).toBe(server === B ? 'changed' : 'unavailable');
    await expect(release.fetch('/api/config', { method: 'PUT', body: '{}' })).rejects.toBeInstanceOf(AppReleaseError);
    expect(fetch).toHaveBeenCalledOnce();
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get(APP_RELEASE_HEADER)).toBe(A);
  });

  it('keeps observed zero and current response data intact', async () => {
    const release = createAppRelease(async () => response(A, { amount: 0 }), A);
    expect(await (await release.fetch('/api/financials')).json()).toEqual({ amount: 0 });
    expect(release.snapshot()).toBe('current');
  });

  it('does not apply an older in-flight response after another request observes a release change', async () => {
    let complete!: (value: Response) => void;
    const release = createAppRelease(vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(resolve => { complete = resolve; }))
      .mockImplementationOnce(async () => response(B)), A);
    const earlier = release.fetch('/api/settings');
    await expect(release.fetch('/api/wall')).rejects.toBeInstanceOf(AppReleaseError);
    complete(response(A, { stale: true }));
    await expect(earlier).rejects.toBeInstanceOf(AppReleaseError);
  });

  it('keeps the owner cache and a mounted credential draft while refusing the changed result', async () => {
    let server = A;
    const fetch = vi.fn(async () => response(server, { saved: true }));
    const release = createAppRelease(fetch, A);
    const runtime = createBrowserRuntime({ mode: 'standalone', clientGeneration: 1 }, {
      origin, fetch, appRelease: release, sendAnswer: async () => {},
    });
    owned.push(runtime.retire);
    runtime.queries.setQueryData(['settings'], { previous: true });
    render(<><input type="password" aria-label="Draft key" defaultValue="synthetic-draft" /><AppUpdateNotice release={release} /></>);
    const input = screen.getByLabelText('Draft key');
    server = B;
    await act(async () => { await expect(runtime.api.fetchSettings()).rejects.toBeInstanceOf(AppReleaseError); });
    expect(runtime.queries.getQueryData(['settings'])).toEqual({ previous: true });
    expect(screen.getByLabelText('Draft key')).toBe(input);
    expect(input).toHaveValue('synthetic-draft');
    const link = screen.getByRole('link', { name: 'Open app in new tab' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(runtime.guard(() => true)()).toBe(true);
  });

  it('checks release before focus/session refresh can retire current drafts', async () => {
    let server = A;
    const fetch = vi.fn(async () => response(server, { mode: 'standalone' }));
    const release = createAppRelease(fetch, A);
    const entry = createBrowserEntry({ origin, fetch, page: window, landing: { kind: 'none' }, appRelease: release });
    owned.push(entry.dispose);
    await entry.refresh();
    const runtime = entry.snapshot().runtime;
    expect(runtime).not.toBeNull();
    server = B;
    await entry.refresh();
    expect(entry.snapshot().runtime).toBe(runtime);
    expect(runtime?.guard(() => true)()).toBe(true);
    expect(release.snapshot()).toBe('changed');
    const calls = fetch.mock.calls.length;
    await entry.refresh();
    expect(fetch).toHaveBeenCalledTimes(calls);
  });

  it('ignores an abandoned release probe while a successor session check is pending', async () => {
    let rejectEarlier!: (error: Error) => void;
    let completeSession!: (value: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => new Promise<Response>((_resolve, reject) => { rejectEarlier = reject; }))
      .mockResolvedValueOnce(response(A))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { completeSession = resolve; }));
    const release = createAppRelease(fetch, A);
    const entry = createBrowserEntry({ origin, fetch, page: window, landing: { kind: 'none' }, appRelease: release });
    owned.push(entry.dispose);
    const abandoned = entry.refresh();
    const successor = entry.refresh();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    rejectEarlier(new Error('abandoned probe'));
    await abandoned;
    expect(entry.snapshot().phase).toBe('checking');
    completeSession(response(A, { mode: 'standalone' }));
    await successor;
    expect(entry.snapshot().phase).toBe('ready');
  });

  it.each(['first-session', 'selected-session', 'pagination'])('keeps the real owner subtree after a %s compatibility refusal', async (stage) => {
    let changing = false;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const selected = new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER);
      const path = String(input);
      const mismatch = changing && (stage === 'first-session' ? path === '/api/session'
        : stage === 'selected-session' ? selected !== null : path.includes('?after='));
      return response(mismatch ? B : A, path === '/api/app-release' ? {} : facts(selected, workspaceId));
    });
    const release = createAppRelease(fetch, A);
    const entry = createBrowserEntry({ origin, fetch, page: window, landing: { kind: 'none' }, appRelease: release });
    owned.push(entry.dispose);
    await entry.refresh(); await entry.choose(workspaceId);
    const runtime = entry.snapshot().runtime!;
    runtime.queries.setQueryData(['settings'], { retained: true });
    render(<OwnedView entry={entry} />);
    const input = screen.getByLabelText('Owned draft');
    changing = true;
    await act(async () => { if (stage === 'pagination') await entry.loadMore(); else await entry.refresh(); });
    expect(entry.snapshot().runtime).toBe(runtime);
    expect(screen.getByLabelText('Owned draft')).toBe(input);
    expect(input).toHaveValue('synthetic-unsaved');
    expect(runtime.queries.getQueryData(['settings'])).toEqual({ retained: true });
    expect(sessionStorage.getItem(tabSelectionKey({ principalId, sessionId }))).toBe(workspaceId);
    expect(screen.getByRole('link', { name: 'Open app in new tab' })).toBeVisible();
    fireEvent.change(input, { target: { value: 'still-mounted' } });
    expect(input).toHaveValue('still-mounted');
    await expect(runtime.api.fetchSettings()).rejects.toThrow();
  });

  it.each(['denied', 'malformed', 'network'])('retires the old owner for a genuine %s session failure', async (kind) => {
    let failing = false;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/app-release') return response(A);
      if (failing) {
        if (kind === 'network') throw new Error('unreachable');
        if (kind === 'denied') return new Response(null, { status: 403, headers: { [APP_RELEASE_HEADER]: A } });
        return response(A, { mode: 'invalid' });
      }
      return response(A, facts(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER)));
    });
    const release = createAppRelease(fetch, A);
    const entry = createBrowserEntry({ origin, fetch, page: window, landing: { kind: 'none' }, appRelease: release });
    owned.push(entry.dispose); await entry.refresh(); await entry.choose(workspaceId);
    const runtime = entry.snapshot().runtime!;
    runtime.queries.setQueryData(['settings'], { retained: false });
    render(<OwnedView entry={entry} />);
    failing = true;
    await act(() => entry.refresh());
    expect(entry.snapshot().phase).toBe('unavailable');
    expect(entry.snapshot().runtime).toBeNull();
    expect(screen.queryByLabelText('Owned draft')).toBeNull();
    expect(runtime.queries.getQueryData(['settings'])).toBeUndefined();
    expect(runtime.guard(() => true)()).toBeUndefined();
  });

  it('rejects a decoded session body after another response observes a release change', async () => {
    let changing = false;
    let finish!: (value: unknown) => void;
    let decoding!: () => void;
    const started = new Promise<void>(resolve => { decoding = resolve; });
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const path = String(input);
      if (path === '/api/observe-change') return response(B);
      const reply = response(A, path === '/api/app-release' ? {} : facts(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER)));
      if (changing && path === '/api/session') vi.spyOn(reply, 'json').mockImplementation(() => {
        decoding(); return new Promise(resolve => { finish = resolve; });
      });
      return reply;
    });
    const release = createAppRelease(fetch, A);
    const entry = createBrowserEntry({ origin, fetch, page: window, landing: { kind: 'none' }, appRelease: release });
    owned.push(entry.dispose);
    await entry.refresh(); await entry.choose(workspaceId);
    const runtime = entry.snapshot().runtime;
    render(<OwnedView entry={entry} />);
    const input = screen.getByLabelText('Owned draft');
    changing = true;
    await act(async () => {
      const refresh = entry.refresh(); await started;
      await expect(release.fetch('/api/observe-change')).rejects.toBeInstanceOf(AppReleaseError);
      finish(facts()); await refresh;
    });
    expect(entry.snapshot().runtime).toBe(runtime);
    expect(screen.getByLabelText('Owned draft')).toBe(input);
    expect(input).toHaveValue('synthetic-unsaved');
    expect(runtime?.guard(() => true)()).toBeUndefined();
  });

  it('freezes work immediately but keeps readable preferences/cache until final retirement', async () => {
    const send = vi.fn(async () => {});
    const runtime = createBrowserRuntime({ mode: 'standalone', clientGeneration: 1 }, {
      origin, fetch: vi.fn(), sendAnswer: send, storage: localStorage,
    });
    owned.push(runtime.retire);
    runtime.preferences.write('columns', 'saved');
    runtime.queries.setQueryData(['settings'], { amount: 0 });
    runtime.answers.schedule({ id: 'pending', answer: 'draft', delayMs: 60_000 });
    runtime.freeze(); runtime.freeze();
    expect(runtime.preferences.read('columns')).toBe('saved');
    expect(() => runtime.preferences.write('columns', 'new')).toThrow();
    expect(runtime.queries.getQueryData(['settings'])).toEqual({ amount: 0 });
    expect(runtime.guard(() => true)()).toBeUndefined();
    expect(runtime.answers.undo('pending')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    await expect(runtime.api.fetchSettings()).rejects.toThrow('no longer active');
    runtime.retire(); runtime.retire();
    expect(runtime.queries.getQueryData(['settings'])).toBeUndefined();
    expect(() => runtime.preferences.read('columns')).toThrow();
  });
});
