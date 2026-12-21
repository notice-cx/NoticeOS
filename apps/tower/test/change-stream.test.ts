import type { ServerResponse } from 'node:http';
import { EventEmitter } from 'node:events';
import { createElement, type ReactNode } from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRuntimeProvider } from '@/lib/browser-context';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { useWork } from '@/hooks/useWork';
import { useWall } from '@/hooks/useWall';
import { useWallFeed } from '@/hooks/useWallFeed';
import { useIntegrationHealth } from '@/hooks/useIntegrationHealth';
import { useConnections } from '@/hooks/useConnections';
import { useGa4Realtime } from '@/hooks/useGa4Realtime';
import { useCalendarUpcoming } from '@/hooks/useCalendarUpcoming';
import { wallMoneyResponse } from './critical-response-fixtures';
import { createChangeWatch, type TopicRead } from '../vite/change-lane';
import { createChangeStream, type ChangeStream } from '@/lib/change-stream';
import { CHANGE_STREAM_PATH } from '@shared/change-topics';
import { HOSTED_WALL_REFRESH_MS } from '@shared/wall';

/** A response the watch writes frames to, closed by `emit("close")`. */
function client() {
  const res = Object.assign(new EventEmitter(), {
    frames: [] as string[], statusCode: 0, headers: {} as Record<string, string>,
    setHeader(name: string, value: string) { res.headers[name] = value; },
    write(frame: string) { res.frames.push(frame); return true; },
  });
  return res;
}
const events = (res: ReturnType<typeof client>) => res.frames.filter((frame) => frame.startsWith('event:'))
  .map((frame) => JSON.parse(frame.split('\ndata: ')[1]!) as unknown);

describe('browser reads on an idle portfolio', () => {
  const hosted = { mode: 'hosted', clientGeneration: 1,
    principalId: '11111111-1111-4111-8111-111111111111', sessionId: '22222222-2222-4222-8222-222222222222',
    workspaceId: '33333333-3333-4333-8333-333333333333' };
  const now = '2026-10-01T12:00:00.000Z';
  const paths = ['/api/wall', '/api/wall/feed', '/api/ga4/realtime', '/api/calendar/upcoming'];
  const fixture: Record<string, unknown> = {
    '/api/wall': wallMoneyResponse(),
    '/api/wall/feed': { generatedAt: now, items: [] },
    '/api/ga4/realtime': { generatedAt: now, assets: [] },
    '/api/calendar/upcoming': { fetchedAt: now, feedsConfigured: 0, feedsOk: 0, calendars: [], meetings: [] },
  };

  afterEach(() => { focusManager.setFocused(undefined); vi.useRealTimers(); });

  it.each([
    { owner: { mode: 'standalone', clientGeneration: 1 }, onOpen: [1, 1, 1, 1], onIdle: [3, 5, 5, 3] },
    { owner: hosted, onOpen: [1, 1, 0, 0], onIdle: [1, 1, 0, 0] },
  ])('tracks entry, visible idle, hidden idle and closed tab in $owner.mode', async ({ owner, onOpen, onIdle }) => {
    vi.useFakeTimers();
    focusManager.setFocused(true);
    const requests: string[] = [];
    const runtime = createBrowserRuntime(owner, { origin: 'https://desk.example', fetch: async input => {
      const path = new URL(String(input)).pathname;
      requests.push(path);
      if (!paths.includes(path)) throw new Error('Unexpected dashboard request');
      return Response.json(fixture[path]);
    }, sendAnswer: async () => {} });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(BrowserRuntimeProvider,
      { value: { runtime, workspaceLabel: null }, children: createElement(QueryClientProvider, { client: runtime.queries }, children) });
    const tab = renderHook(() => {
      useWall(); useWallFeed(); useGa4Realtime(); useCalendarUpcoming();
    }, { wrapper });
    const counts = () => paths.map(path => requests.filter(asked => asked === path).length);
    try {
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(counts()).toEqual(onOpen);
      await act(() => vi.advanceTimersByTimeAsync(121_000));
      expect(counts()).toEqual(onIdle);
      focusManager.setFocused(false);
      await act(() => vi.advanceTimersByTimeAsync(121_000));
      expect(counts()).toEqual(onIdle);
      tab.unmount();
      runtime.retire();
      await act(() => vi.advanceTimersByTimeAsync(121_000));
      expect(counts()).toEqual(onIdle);
    } finally { tab.unmount(); runtime.retire(); }
  });

  it('drops a held hosted report when returning to the tab is refused', async () => {
    focusManager.setFocused(true);
    const request = vi.fn<typeof fetch>().mockImplementationOnce(async () => Response.json(wallMoneyResponse()))
      .mockImplementationOnce(async () => Response.json({ error: 'unavailable' }, { status: 403 }));
    const refreshSession = vi.fn(async () => {});
    const runtime = createBrowserRuntime(hosted, { origin: 'https://desk.example', fetch: request, sendAnswer: async () => {} });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(BrowserRuntimeProvider,
      { value: { runtime, workspaceLabel: null, refreshSession }, children: createElement(QueryClientProvider, { client: runtime.queries }, children) });
    const tab = renderHook(useWall, { wrapper });
    try {
      await waitFor(() => expect(tab.result.current.data?.generatedAt).toBe(now));
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await waitFor(() => expect(refreshSession).toHaveBeenCalledTimes(1));
      expect(request).toHaveBeenCalledTimes(2);
      expect(tab.result.current.data).toBeUndefined();
      expect(refreshSession).toHaveBeenCalledTimes(1);
    } finally { tab.unmount(); runtime.retire(); }
  });

  it('checks the visible hosted report and health every five minutes, then pauses both while hidden', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(now));
    focusManager.setFocused(true);
    const reads: string[] = [];
    const runtime = createBrowserRuntime(hosted, { origin: 'https://desk.example', sendAnswer: async () => {},
      fetch: async input => {
        const path = new URL(String(input)).pathname;
        reads.push(path);
        const generatedAt = new Date().toISOString();
        if (path === '/api/wall') return Response.json({ ...wallMoneyResponse(), generatedAt });
        if (path === '/api/integrations/health') return Response.json({ generatedAt, available: true, items: [], events: [] });
        if (path === '/api/integrations/providers') {
          return Response.json({ generatedAt, keyPresent: true, blockers: [], keyReason: null, providers: [] });
        }
        throw new Error('Unexpected dashboard request ' + path);
      },
    });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(BrowserRuntimeProvider,
      { value: { runtime, workspaceLabel: null }, children: createElement(QueryClientProvider, { client: runtime.queries }, children) });
    const tab = renderHook(() => ({ wall: useWall(), connections: useConnections(false) }), { wrapper });
    const count = (path: string) => reads.filter(read => read === path).length;
    try {
      await act(async () => { await vi.dynamicImportSettled(); });
      await act(() => vi.advanceTimersByTimeAsync(121_000));
      expect(reads.sort()).toEqual(['/api/integrations/health', '/api/integrations/providers', '/api/wall']);
      expect(tab.result.current.wall.data?.generatedAt).toBe(now);
      expect(tab.result.current.connections.credentials?.size).toBe(0);
      await act(() => vi.advanceTimersByTimeAsync(HOSTED_WALL_REFRESH_MS - 121_000 + 10));
      expect(count('/api/wall')).toBe(2);
      expect(count('/api/integrations/health')).toBe(2);
      expect(count('/api/integrations/providers')).toBe(1);
      const refreshed = new Date(Date.parse(now) + HOSTED_WALL_REFRESH_MS).toISOString();
      expect(tab.result.current.wall.data?.generatedAt).toBe(refreshed);
      expect(tab.result.current.connections.snapshot?.checkedAt).toBe(refreshed);
      focusManager.setFocused(false);
      await act(() => vi.advanceTimersByTimeAsync(2 * HOSTED_WALL_REFRESH_MS));
      expect(reads).toHaveLength(5);
      focusManager.setFocused(true);
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(count('/api/wall')).toBe(3);
      expect(count('/api/integrations/health')).toBe(3);
      expect(count('/api/integrations/providers')).toBe(2);
    } finally { tab.unmount(); runtime.retire(); }
  });

  it.each([
    { workspaceRole: 'owner' as const, visible: 5, hidden: 5 },
    { workspaceRole: 'viewer' as const, visible: 0, hidden: 0 },
  ])('reads hosted live counts every 30 seconds for an $workspaceRole only while the tab is visible', async ({ workspaceRole, visible, hidden }) => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(now));
    focusManager.setFocused(true);
    const request = vi.fn<typeof fetch>(async () => {
      const at = new Date().toISOString();
      return Response.json({ generatedAt: at, assets: [{ asset: 'example.com', status: 'success', activeUsers5m: 2, activeUsers30m: 5,
        activeUsersByMinute: null, hourlyActiveUsers: null, hourlyErrorCode: 'ga4_realtime_history', observedAt: at, timeZone: 'UTC', errorCode: null }] });
    });
    const runtime = createBrowserRuntime(hosted, { origin: 'https://desk.example', fetch: request, sendAnswer: async () => {} });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(BrowserRuntimeProvider,
      { value: { runtime, workspaceLabel: null, workspaceRole }, children: createElement(QueryClientProvider, { client: runtime.queries }, children) });
    const tab = renderHook(useGa4Realtime, { wrapper });
    try {
      await act(() => vi.advanceTimersByTimeAsync(121_000));
      expect(request).toHaveBeenCalledTimes(visible);
      if (visible) expect(tab.result.current.data?.assets[0]).toMatchObject({ status: 'success', activeUsers30m: 5 });
      focusManager.setFocused(false);
      await act(() => vi.advanceTimersByTimeAsync(121_000));
      expect(request).toHaveBeenCalledTimes(hidden);
    } finally { tab.unmount(); runtime.retire(); window.sessionStorage.clear(); }
  });

  it('reads the hosted calendar with the report, pauses it while hidden and drops it when access ends', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(now));
    focusManager.setFocused(true);
    let status = 200;
    const request = vi.fn<typeof fetch>(async () => status === 200
      ? Response.json({ fetchedAt: new Date().toISOString(), feedsConfigured: 1, feedsOk: 1, calendars: [{ id: 'work', color: null, status: 'ok' }], meetings: [] })
      : Response.json({ error: 'workspace_entry_unavailable' }, { status }));
    const runtime = createBrowserRuntime(hosted, { origin: 'https://desk.example', fetch: request, sendAnswer: async () => {} });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(BrowserRuntimeProvider,
      { value: { runtime, workspaceLabel: null, workspaceRole: 'owner' }, children: createElement(QueryClientProvider, { client: runtime.queries }, children) });
    const tab = renderHook(useCalendarUpcoming, { wrapper });
    try {
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(tab.result.current.data?.fetchedAt).toBe(now);
      await act(() => vi.advanceTimersByTimeAsync(HOSTED_WALL_REFRESH_MS));
      expect(request).toHaveBeenCalledTimes(2);
      focusManager.setFocused(false);
      await act(() => vi.advanceTimersByTimeAsync(3 * HOSTED_WALL_REFRESH_MS));
      expect(request).toHaveBeenCalledTimes(2);
      status = 403;
      focusManager.setFocused(true);
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(request).toHaveBeenCalledTimes(3);
      expect(tab.result.current.data).toBeUndefined();
    } finally { tab.unmount(); runtime.retire(); window.sessionStorage.clear(); }
  });

  it.each(['viewer', undefined] as const)('asks for no hosted calendar as %s', async workspaceRole => {
    const request = vi.fn<typeof fetch>();
    const runtime = createBrowserRuntime(hosted, { origin: 'https://desk.example', fetch: request, sendAnswer: async () => {} });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(BrowserRuntimeProvider,
      { value: { runtime, workspaceLabel: null, workspaceRole }, children: createElement(QueryClientProvider, { client: runtime.queries }, children) });
    const tab = renderHook(useCalendarUpcoming, { wrapper });
    expect(tab.result.current.isFetching).toBe(false);
    expect(request).not.toHaveBeenCalled();
    tab.unmount(); runtime.retire();
  });
});

describe("the server's one check for every open page", () => {
  afterEach(() => { vi.useRealTimers(); });

  it('sends unchanged topics their new answer times and names the topics whose content changed', async () => {
    vi.useFakeTimers();
    const content: Record<string, string> = { '/api/work': 'a', '/api/wall': 'a', '/api/wall/feed': 'a', '/api/integrations/health': 'a' };
    const reads: string[] = [];
    const read: TopicRead = async (path, validator) => {
      reads.push(path);
      const current = `"${content[path]}"`;
      const times: Record<string, string> = validator === current ? { generatedAt: `t${reads.length}` } : {};
      return { status: validator === current ? 304 : 200, validator: current, times };
    };
    const watch = createChangeWatch(read, 1_000);
    const [one, two] = [client(), client()];
    watch.open(one as unknown as ServerResponse);
    watch.open(two as unknown as ServerResponse);
    await watch.check();
    // The first reads set what later ones are compared with.
    expect(events(one)).toEqual([]);
    expect(reads).toHaveLength(4);

    content['/api/wall/feed'] = 'b';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads).toHaveLength(8);
    for (const res of [one, two]) {
      expect(events(res)).toContainEqual({ kind: 'change', topics: ['wall-feed'] });
      expect(events(res)).toContainEqual({ kind: 'fresh', topic: 'work', times: { generatedAt: 't5' } });
    }
    expect(one.headers['content-type']).toBe('text/event-stream; charset=utf-8');

    // The last page gone, the server stops reading.
    one.emit('close'); two.emit('close');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toHaveLength(8);
  });

  it('stops: ends every stream, reads no more, and resolves only once a read under way has finished', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    let reads = 0;
    const read: TopicRead = async () => {
      reads++;
      if (reads === 1) await new Promise<void>((resolve) => { finish = resolve; });
      return { status: 200, validator: '"a"', times: {} };
    };
    const watch = createChangeWatch(read, 1_000);
    const page = Object.assign(client(), { ended: false, end() { page.ended = true; } });
    watch.open(page as unknown as ServerResponse);
    let stopped = false;
    const stopping = watch.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(page.ended).toBe(true);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    const after = reads;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toBe(after);
  });
});

/** A browser's stream: a fake EventSource the test drives, a channel between
 * tabs and a lock that grants at once. */
class FakeSource extends EventTarget {
  static last: FakeSource | null = null;
  closed = false;
  constructor(readonly url: string) { super(); FakeSource.last = this; }
  close() { this.closed = true; }
  emit(kind: string, data?: unknown) {
    this.dispatchEvent(data === undefined ? new Event(kind) : new MessageEvent(kind, { data: JSON.stringify(data) }));
  }
}
class FakeChannel {
  static last: FakeChannel | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor() { FakeChannel.last = this; }
  postMessage() {}
  close() {}
}
function fakePage() {
  return Object.assign(new EventTarget(), {
    EventSource: FakeSource,
    BroadcastChannel: FakeChannel,
    navigator: { locks: { request: (_name: string, _options: unknown, held: () => Promise<void>) => held() } },
    document: { readyState: 'complete' },
  }) as unknown as Window;
}

describe("a page's change stream", () => {
  it.each(['locks', 'BroadcastChannel'] as const)('receives layout changes without %s and releases its direct stream', missing => {
    const page = fakePage();
    if (missing === 'locks') Object.defineProperty(page.navigator, 'locks', { value: undefined });
    else Object.defineProperty(page, 'BroadcastChannel', { value: undefined });
    FakeSource.last = null;
    const queries = new QueryClient();
    const invalidate = vi.spyOn(queries, 'invalidateQueries').mockResolvedValue();
    const stream = createChangeStream(queries, page);
    try {
      expect(FakeSource.last).not.toBeNull();
      const source = FakeSource.last!;
      source.emit('open');
      expect(stream.connected()).toBe(true);
      invalidate.mockClear();
      source.emit('change', { topics: ['wall'] });
      expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([['wall']]);
      source.emit('error');
      expect(stream.connected()).toBe(false);
      source.emit('open');
      expect(stream.connected()).toBe(true);
      stream.close();
      expect(source.closed).toBe(true);
      expect(stream.connected()).toBe(false);
    } finally { stream.close(); queries.clear(); }
  });

  it('refreshes cached queries when a follower first receives a connected status', () => {
    const queries = new QueryClient();
    queries.setQueryData(['work'], { projects: ['old'] });
    const invalidate = vi.spyOn(queries, 'invalidateQueries').mockResolvedValue();
    const stream = createChangeStream(queries, fakePage());
    try {
      FakeChannel.last!.onmessage?.(new MessageEvent('message', { data: { kind: 'status', connected: true } }));
      expect(stream.connected()).toBe(true);
      expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(
        [['work'], ['tasks'], ['task'], ['wall'], ['wall-feed'], ['integration-health']]);
    } finally { stream.close(); queries.clear(); }
  });

  it('stops polling while it is open, reads a changed topic, keeps an unchanged one current, and reads everything once after a reconnect', async () => {
    const queries = new QueryClient();
    queries.setQueryData(['work'], { generatedAt: 'old', capturedAt: 'old', projects: [] });
    queries.setQueryData(['wall'], { generatedAt: 'old', assets: [] });
    const invalidate = vi.spyOn(queries, 'invalidateQueries').mockResolvedValue();
    const stream = createChangeStream(queries, fakePage());
    const source = FakeSource.last!;
    expect(source.url).toBe(CHANGE_STREAM_PATH);
    const heard = vi.fn();
    stream.subscribe(heard);

    source.emit('open');
    expect(stream.connected()).toBe(true);
    expect(invalidate).toHaveBeenCalledTimes(6);
    invalidate.mockClear();

    source.emit('change', { kind: 'change', topics: ['work'] });
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([['work'], ['tasks'], ['task']]);

    source.emit('fresh', { kind: 'fresh', topic: 'work', times: { generatedAt: 'new', capturedAt: 'new' } });
    expect(queries.getQueryData(['work'])).toEqual({ generatedAt: 'new', capturedAt: 'new', projects: [] });

    // A dropped stream polls again; its return reads every pushed topic once.
    source.emit('error');
    expect(stream.connected()).toBe(false);
    invalidate.mockClear();
    source.emit('open');
    expect(stream.connected()).toBe(true);
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(
      [['work'], ['tasks'], ['task'], ['wall'], ['wall-feed'], ['integration-health']]);

    stream.close();
    expect(source.closed).toBe(true);
    expect(stream.connected()).toBe(false);
    expect(heard).toHaveBeenCalled();
  });

  it('opens only once the page has loaded', () => {
    FakeSource.last = null;
    const page = Object.assign(new EventTarget(), fakePage(), { document: { readyState: 'loading' } }) as unknown as Window;
    const stream = createChangeStream(new QueryClient(), page);
    expect(FakeSource.last).toBeNull();
    page.dispatchEvent(new Event('load'));
    expect(FakeSource.last).not.toBeNull();
    stream.close();
  });

  it('is not opened where the browser has no event stream', () => {
    const stream = createChangeStream(new QueryClient(), { navigator: {} } as unknown as Window);
    expect(stream.connected()).toBe(false);
  });
});

describe('a polled read while the stream delivers it', () => {
  afterEach(() => { vi.useRealTimers(); });

  async function readsOver(pushed: boolean, ms: number) {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ generatedAt: 'now', projects: [] }));
    const runtime = createBrowserRuntime<(keepalive: boolean) => Promise<void>>({ mode: 'standalone', clientGeneration: 0 },
      { origin: 'https://desk.example', fetch, sendAnswer: async () => {} });
    const changes: ChangeStream = { connected: () => pushed, subscribe: () => () => {}, close() {} };
    const wrapper = ({ children }: { children: ReactNode }) => createElement(BrowserRuntimeProvider, {
      value: { runtime: { ...runtime, changes }, workspaceLabel: null },
      children: createElement(QueryClientProvider, { client: runtime.queries, children }),
    });
    const { unmount } = renderHook(() => useWork(), { wrapper });
    await vi.advanceTimersByTimeAsync(ms);
    unmount();
    runtime.retire();
    return fetch.mock.calls.length;
  }

  it('is read once and not polled while pushed, and polled every 30 s otherwise', async () => {
    expect(await readsOver(true, 95_000)).toBe(1);
    expect(await readsOver(false, 95_000)).toBe(4);
  });
});

describe('shared demo browser runtime', () => {
  afterEach(() => { vi.useRealTimers(); });
  const workspaceId = '11111111-1111-4111-8111-111111111111';

  it('opens only for standalone and unprefixed demos; freezes and retires its stream', () => {
    const hosted = { mode: 'hosted', workspaceId, principalId: workspaceId, sessionId: workspaceId, clientGeneration: 0 };
    for (const [identity, apiBase, expected] of [
      [{ mode: 'standalone', clientGeneration: 0 }, '/api/', true],
      [{ mode: 'demo', workspaceId, clientGeneration: 0 }, '/api/', true],
      [hosted, '/api/', false],
      [{ mode: 'demo', workspaceId, clientGeneration: 0 }, `/visit/${'a'.repeat(32)}/api/`, false],
    ] as const) {
      FakeSource.last = null;
      const runtime = createBrowserRuntime(identity, { origin: 'https://demo.example.com', apiBase,
        fetch: async () => Response.json({}), page: fakePage(), sendAnswer: async () => {} });
      try {
        expect(FakeSource.last !== null).toBe(expected);
        if (expected) {
          const source = FakeSource.last!;
          expect(source.url).toBe('https://demo.example.com/api/changes');
          source.emit('open'); expect(runtime.changes.connected()).toBe(true);
          runtime.freeze(); expect(source.closed).toBe(true); expect(runtime.changes.connected()).toBe(false);
        }
      } finally { runtime.retire(); }
    }
  });

  it.each([true, false])('refreshes queries and resumes polling on disconnect with shared connection %s', async shared => {
    vi.useFakeTimers();
    const reads: string[] = [];
    const page = fakePage();
    if (!shared) Object.defineProperty(page.navigator, 'locks', { value: undefined });
    const runtime = createBrowserRuntime({ mode: 'demo', workspaceId, clientGeneration: 0 }, {
      origin: 'https://demo.example.com', page, sendAnswer: async () => {},
      fetch: async input => {
        const path = new URL(String(input)).pathname; reads.push(path);
        return Response.json(path === '/api/wall' ? wallMoneyResponse() : {
          generatedAt: '2026-10-01T12:00:00.000Z', projects: [], items: [], events: [], available: true,
        });
      },
    });
    const source = FakeSource.last!;
    const wrapper = ({ children }: { children: ReactNode }) => createElement(BrowserRuntimeProvider, {
      value: { runtime, workspaceLabel: null }, children: createElement(QueryClientProvider, { client: runtime.queries, children }),
    });
    const hook = renderHook(() => { useWork(); useWall(); useWallFeed(); useIntegrationHealth(); }, { wrapper });
    const counts = () => Object.fromEntries(['/api/work', '/api/wall', '/api/wall/feed', '/api/integrations/health'].map(path => [path, reads.filter(read => read === path).length]));
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(reads).toHaveLength(4);
      await act(async () => { source.emit('open'); await vi.advanceTimersByTimeAsync(1); });
      expect(Object.values(counts())).toEqual([2, 2, 2, 2]);
      await act(async () => { await vi.advanceTimersByTimeAsync(95_000); });
      expect(Object.values(counts())).toEqual([2, 2, 2, 2]);
      await act(async () => { source.emit('change', { topics: ['work'] }); await vi.advanceTimersByTimeAsync(1); });
      expect(Object.values(counts())).toEqual([3, 2, 2, 2]);
      await act(async () => { source.emit('error'); await vi.advanceTimersByTimeAsync(61_000); });
      expect(Object.values(counts())).toEqual([5, 3, 4, 4]);
    } finally { hook.unmount(); runtime.retire(); }
    expect(source.closed).toBe(true);
  });
});
