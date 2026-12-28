import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureBrowserLanding, createBrowserEntry, type BrowserEntry } from '@/lib/browser-entry';
import { decodeBrowserSession, tabSelectionKey } from '@/lib/browser-session';
import { createBrowserAuth } from '@/lib/browser-auth';
import { ACCEPT_INVITATION_PATH, EMAIL_CODE_PATHS, EMAIL_ENROLLMENT_HEADERS, emailEnrollmentUrl, parseEmailEnrollmentLanding } from '../../../scripts/identity-protocol.mjs';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../../../scripts/browser-request-policy.mjs';
import type { ApiTransport } from '@/lib/api';
import { settingsResponse } from './critical-response-fixtures';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SA = '33333333-3333-4333-8333-333333333333';
const SB = '44444444-4444-4444-8444-444444444444';
const WA = '55555555-5555-4555-8555-555555555555';
const WB = '66666666-6666-4666-8666-666666666666';
const workspace = (workspaceId = WA, role = 'owner', status = 'active') => ({ workspaceId, displayName: workspaceId === WA ? 'Workspace A' : 'Workspace B', role, status });
const snapshot = (selected: string | null = null, person = A, sessionId = SA, role = 'owner') => ({
  mode: 'hosted', session: { principalId: person, sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString() },
  workspaces: [workspace(WA, role), workspace(WB, role)], nextCursor: null,
  selectedWorkspace: selected === null ? null : workspace(selected, role),
});
const entries: BrowserEntry[] = [];
function entry(fetch: ApiTransport, workspacePaths = false) {
  const value = createBrowserEntry({ origin: window.location.origin, page: window, fetch, workspacePaths, landing: captureBrowserLanding(window) });
  entries.push(value); return value;
}
afterEach(() => {
  for (const value of entries.splice(0)) value.dispose();
  window.sessionStorage.clear(); window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.useRealTimers(); vi.restoreAllMocks();
});

describe('workspace addresses', () => {
  const cloud = (fetch: ApiTransport) => entry(fetch, true);
  const named = (selected: string | null = null) => {
    const record = (id: string) => ({ ...workspace(id), slug: id === WA ? 'east' : 'the-new-cool-startup' });
    return { ...snapshot(selected), workspaces: [record(WA), record(WB)], selectedWorkspace: selected ? record(selected) : null };
  };
  const respond: ApiTransport = async (_input, init) => Response.json(named(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER)));

  it('chooses the active member named by a deep link ahead of a tab preference, preserving the page', async () => {
    window.sessionStorage.setItem(tabSelectionKey({ principalId: A, sessionId: SA }), WA);
    window.history.replaceState(null, '', '/the-new-cool-startup/settings?range=7#details');
    const value = cloud(respond);
    await value.refresh();
    expect(value.snapshot().runtime?.owner).toMatchObject({ workspaceId: WB });
    expect(location.pathname + location.search + location.hash).toBe('/the-new-cool-startup/settings?range=7#details');
    value.switchWorkspace();
    expect(location.pathname).toBe('/');
    await value.refresh();
    await value.choose(WA);
    expect(location.pathname).toBe('/east');
    expect(value.snapshot().runtime?.owner).toMatchObject({ workspaceId: WA });
  });
  it('preserves existing self-hosted paths with a named session', async () => {
    window.sessionStorage.setItem(tabSelectionKey({ principalId: A, sessionId: SA }), WA);
    window.history.replaceState(null, '', '/settings/members');
    const value = entry(respond);
    await value.refresh();
    expect(value.snapshot().runtime?.owner).toMatchObject({ workspaceId: WA });
    expect(location.pathname).toBe('/settings/members');
  });
  it('refuses an unverified Cloud address even after an explicit selection on an older schema', async () => {
    window.history.replaceState(null, '', '/east/agents');
    const value = cloud(async (_input, init) => Response.json(snapshot(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER))));
    await value.refresh();
    expect(value.snapshot().phase).toBe('choose');
    await value.choose(WA);
    expect(value.snapshot().runtime).toBeNull();
    expect(value.snapshot().phase).toBe('unavailable');
  });
  it.each(['/', '/sign-in'])('opens a person\'s only workspace at its address after they sign in on %s', async path => {
    window.history.replaceState(null, '', path);
    const selections: (string | null)[] = [];
    const value = cloud(async (_input, init) => {
      const selected = new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER); selections.push(selected);
      return Response.json({ ...named(selected), workspaces: [named().workspaces[0]] });
    });
    await value.signedIn();
    expect(value.snapshot().phase).toBe('ready');
    expect(value.snapshot().runtime?.owner).toMatchObject({ workspaceId: WA });
    expect(location.pathname).toBe('/east');
    // The server confirms the selection before anything opens.
    expect(selections.at(-1)).toBe(WA);
  });
  it('shows both workspaces to a person who has two', async () => {
    const value = cloud(respond);
    await value.signedIn();
    expect(value.snapshot().phase).toBe('choose');
    expect(value.snapshot().choices.map(item => item.workspaceId)).toEqual([WA, WB]);
    expect(location.pathname).toBe('/');
  });
  it('never answers an address the person cannot open with their only workspace', async () => {
    window.history.replaceState(null, '', '/unknown/agents');
    const value = cloud(async (_input, init) => Response.json({
      ...named(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER)), workspaces: [named().workspaces[0]] }));
    await value.refresh();
    expect(value.snapshot().phase).toBe('choose'); expect(value.snapshot().runtime).toBeNull();
  });
  it('keeps a named destination through sign-in', async () => {
    window.history.replaceState(null, '', '/east/agents');
    const value = cloud(respond);
    await value.signedIn();
    expect(value.snapshot().runtime?.owner).toMatchObject({ workspaceId: WA });
    expect(location.pathname).toBe('/east/agents');
  });
  it.each(['/system', '/unknown/agents', '/demo', '/bad%20name', '/East/settings'])('never uses the last workspace for %s', async path => {
    window.sessionStorage.setItem(tabSelectionKey({ principalId: A, sessionId: SA }), WA);
    window.history.replaceState(null, '', path);
    const value = cloud(respond);
    await value.refresh();
    expect(value.snapshot().runtime).toBeNull();
    expect(value.snapshot().phase).toBe('choose');
  });
  it('rejects the selection if its address changed after the list was read', async () => {
    window.history.replaceState(null, '', '/east/settings');
    const value = cloud(async (_input, init) => {
      const result = named(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER));
      if (result.selectedWorkspace) {
        result.workspaces[0]!.slug = 'renamed';
        result.selectedWorkspace.slug = 'renamed';
      }
      return Response.json(result);
    });
    await value.refresh();
    expect(value.snapshot().runtime).toBeNull();
    expect(value.snapshot().phase).toBe('unavailable');
  });
  it('reads the next membership page without inventing a selected workspace', async () => {
    window.history.replaceState(null, '', '/the-new-cool-startup/agents');
    const value = cloud(async (input, init) => {
      const selected = new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER);
      if (selected) return Response.json(named(selected));
      const after = String(input).includes('?after=');
      return Response.json({ ...named(), workspaces: [named().workspaces[after ? 1 : 0]], nextCursor: after ? null : WA });
    });
    await value.refresh();
    expect(value.snapshot().runtime?.owner).toMatchObject({ workspaceId: WB });
  });
});

describe('verified tab entry', () => {
  it('identifies the person before it selects their only workspace, then sends selected/session facts', async () => {
    const calls: { url: string; headers: Headers }[] = [];
    const fetch: ApiTransport = async (input, init) => {
      const url = String(input); const headers = new Headers(init?.headers);
      calls.push({ url, headers });
      if (url.endsWith('/api/settings')) return Response.json(settingsResponse({ own: 'A' }));
      const body = snapshot(headers.get(WORKSPACE_SELECTION_HEADER)); body.workspaces = [workspace()];
      return Response.json(body);
    };
    const value = entry(fetch);
    await value.refresh();
    expect(calls.map(call => call.headers.get(WORKSPACE_SELECTION_HEADER))).toEqual([null, WA]);
    const runtime = value.snapshot().runtime!;
    expect(runtime.owner.mode).toBe('hosted');
    await runtime.api.fetchSettings();
    expect(calls.at(-1)?.headers.get(WORKSPACE_SELECTION_HEADER)).toBe(WA);
    expect(calls.at(-1)?.headers.get(WORKSPACE_SESSION_HEADER)).toBe(SA);
  });
  it('revalidates saved selection after identifying the current session', async () => {
    const calls: Headers[] = [];
    window.sessionStorage.setItem(tabSelectionKey({ principalId: A, sessionId: SA }), WB);
    const value = entry(async (_input, init) => {
      const headers = new Headers(init?.headers); calls.push(headers);
      return Response.json(snapshot(headers.get(WORKSPACE_SELECTION_HEADER)));
    });
    await value.refresh();
    expect(calls.map(headers => headers.get(WORKSPACE_SELECTION_HEADER))).toEqual([null, WB]);
    expect(value.snapshot().runtime?.owner).toMatchObject({ workspaceId: WB });
  });
  it('does not import a predecessor person or session selection', async () => {
    window.sessionStorage.setItem(tabSelectionKey({ principalId: A, sessionId: SA }), WA);
    const value = entry(async (_input, init) => Response.json(snapshot(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER), B, SB)));
    await value.refresh();
    expect(value.snapshot().phase).toBe('choose');
    expect(value.snapshot().runtime).toBeNull();
  });
  it('retirement refuses old reads and queued answers before a successor is selected', async () => {
    const send = vi.fn(async () => {});
    const value = entry(async (_input, init) => Response.json(snapshot(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER))));
    await value.refresh(); await value.choose(WA);
    const old = value.snapshot().runtime!;
    old.answers.schedule({ id: 'same-id', answer: send, delayMs: 20_000 });
    value.switchWorkspace();
    await expect(old.api.fetchSettings()).rejects.toThrow('no longer active');
    expect(old.answers.undo('same-id')).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it('suppresses a slow predecessor bootstrap completion', async () => {
    let release!: (response: Response) => void;
    let calls = 0;
    const value = entry(async () => ++calls === 1 ? new Promise<Response>(resolve => { release = resolve; }) : Response.json(snapshot(null, B, SB)));
    const first = value.refresh();
    await value.refresh();
    release(Response.json(snapshot(WA)));
    await first;
    expect(value.snapshot().phase).toBe('choose');
    expect(value.snapshot().session).toMatchObject({ session: { principalId: B, sessionId: SB } });
  });
  it('replaces runtime/cache on fresh role observations even with the same identifiers', async () => {
    let role = 'owner';
    const value = entry(async (_input, init) => Response.json(snapshot(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER), A, SA, role)));
    await value.refresh(); await value.choose(WA);
    const old = value.snapshot().runtime!;
    old.queries.setQueryData(['settings'], 'old');
    role = 'viewer'; await value.refresh();
    const next = value.snapshot().runtime!;
    expect(next.ownerKey).not.toBe(old.ownerKey);
    expect(next.queries.getQueryData(['settings'])).toBeUndefined();
    expect(next.guard(() => true)()).toBe(true);
    expect(old.guard(() => true)()).toBeUndefined();
  });
  it('keeps verified zero memberships distinct from sign-out and inactive choices disabled', async () => {
    let body = { ...snapshot(), workspaces: [] as ReturnType<typeof workspace>[] };
    const value = entry(async () => Response.json(body));
    await value.refresh(); expect(value.snapshot().phase).toBe('choose'); expect(value.snapshot().choices).toEqual([]);
    body = { ...snapshot(), workspaces: [workspace(WA, 'owner', 'suspended')] };
    await value.refresh(); await value.choose(WA);
    expect(value.snapshot().runtime).toBeNull();
    expect(value.snapshot().phase).toBe('choose');
  });
  it('loads the next page without treating the cursor as selected authority', async () => {
    const calls: Headers[] = [];
    const value = entry(async (input, init) => {
      const headers = new Headers(init?.headers); calls.push(headers);
      const next = String(input).includes('?after=');
      return Response.json({ ...snapshot(headers.get(WORKSPACE_SELECTION_HEADER)), workspaces: [workspace(next ? WB : WA)], nextCursor: next ? null : WA });
    });
    await value.refresh(); await value.loadMore();
    expect(value.snapshot().choices.map(item => item.workspaceId)).toEqual([WA, WB]);
    expect(calls.every(headers => headers.get(WORKSPACE_SELECTION_HEADER) === null)).toBe(true);
    await value.choose(WB);
    expect(value.snapshot().runtime?.owner).toMatchObject({ workspaceId: WB });
  });
  it('refuses malformed bootstrap and failed saved selection without another workspace fallback', async () => {
    window.sessionStorage.setItem(tabSelectionKey({ principalId: A, sessionId: SA }), WA);
    const value = entry(async (_input, init) => new Headers(init?.headers).has(WORKSPACE_SELECTION_HEADER) ? new Response('', { status: 403 }) : Response.json(snapshot()));
    await value.refresh();
    expect(value.snapshot().phase).toBe('unavailable'); expect(value.snapshot().runtime).toBeNull();
    expect(window.sessionStorage.getItem(tabSelectionKey({ principalId: A, sessionId: SA }))).toBeNull();
    await value.refresh(); expect(value.snapshot().phase).toBe('choose');
    for (const body of [{ mode: 'hosted' }, { ...snapshot(), workspaces: [workspace(), workspace()] }, { ...snapshot(WA), selectedWorkspace: workspace(WA, 'owner', 'suspended') }]) {
      expect(() => decodeBrowserSession(body)).toThrow();
    }
  });
  it('pagehide immediately retires and pageshow creates a fresh verified lifetime', async () => {
    const value = entry(async () => Response.json({ mode: 'standalone' }));
    await value.refresh(); const old = value.snapshot().runtime!;
    window.dispatchEvent(new Event('pagehide'));
    expect(value.snapshot().runtime).toBeNull(); expect(old.guard(() => true)()).toBeUndefined();
    window.dispatchEvent(new Event('pageshow'));
    await vi.waitFor(() => expect(value.snapshot().phase).toBe('ready'));
    expect(value.snapshot().runtime?.ownerKey).not.toBe(old.ownerKey);
  });
  it("a page's first pageshow keeps the lifetime it already read", async () => {
    let reads = 0;
    const value = entry(async () => { reads++; return Response.json({ mode: 'standalone' }); });
    await value.refresh(); const first = value.snapshot().runtime!;
    window.dispatchEvent(new Event('pageshow'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(value.snapshot().runtime).toBe(first);
    expect(reads).toBe(1);
  });
  describe('a tab that becomes visible again', () => {
    let role = 'owner';
    let person = A;
    let sessionId = SA;
    let reads = 0;
    async function returningTab(change = () => {}) {
      role = 'owner'; person = A; sessionId = SA; reads = 0;
      const value = entry(async (_input, init) => {
        reads++;
        return Response.json(snapshot(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER), person, sessionId, role));
      });
      await value.refresh(); await value.choose(WA);
      const old = value.snapshot().runtime!;
      old.queries.setQueryData(['tasks'], 'cached');
      reads = 0;
      change();
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      return { value, old };
    }
    it('keeps its runtime and cache when the server names the same lifetime', async () => {
      const { value, old } = await returningTab();
      await vi.waitFor(() => expect(reads).toBe(2));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(value.snapshot().phase).toBe('ready');
      expect(value.snapshot().runtime).toBe(old);
      expect(old.guard(() => true)()).toBe(true);
      expect(old.queries.getQueryData(['tasks'])).toBe('cached');
    });
    it('replaces its runtime when the role changed', async () => {
      const { value, old } = await returningTab(() => { role = 'viewer'; });
      await vi.waitFor(() => expect(value.snapshot().runtime?.ownerKey).not.toBe(old.ownerKey));
      expect(value.snapshot().runtime?.queries.getQueryData(['tasks'])).toBeUndefined();
      expect(old.guard(() => true)()).toBeUndefined();
    });
    it('retires its runtime when another person now holds the browser session', async () => {
      const { value, old } = await returningTab(() => { person = B; sessionId = SB; });
      await vi.waitFor(() => expect(value.snapshot().phase).toBe('choose'));
      expect(value.snapshot().runtime).toBeNull();
      expect(old.guard(() => true)()).toBeUndefined();
    });
  });
  describe('when the sign-in should end', () => {
    async function atTheEnd(next: () => ReturnType<typeof snapshot>) {
      vi.useFakeTimers();
      let body = snapshot;
      const value = entry(async (_input, init) => Response.json(body(new Headers(init?.headers).get(WORKSPACE_SELECTION_HEADER))));
      await value.refresh(); await value.choose(WA);
      const old = value.snapshot().runtime!;
      body = next as typeof snapshot;
      await vi.advanceTimersByTimeAsync(61_000);
      return { value, old };
    }
    it('keeps the view and its drafts when the sign-in was renewed, in this tab or another', async () => {
      const { value, old } = await atTheEnd(() => snapshot(WA));
      expect(value.snapshot().runtime).toBe(old);
      expect(old.guard(() => true)()).toBe(true);
    });
    it('asks for a sign-in when it was not', async () => {
      const { value, old } = await atTheEnd(() => ({ ...snapshot(), session: null, workspaces: [], selectedWorkspace: null }) as unknown as ReturnType<typeof snapshot>);
      expect(value.snapshot().phase).toBe('signed-out');
      expect(old.guard(() => true)()).toBeUndefined();
    });
  });
  describe('a sign-in screen that becomes visible again', () => {
    const signedOut = { mode: 'hosted', session: null, workspaces: [], selectedWorkspace: null, nextCursor: null };
    async function returningSignIn(next: unknown) {
      let reads = 0;
      let body: unknown = signedOut;
      const value = entry(async () => { reads++; return Response.json(body); });
      await value.refresh();
      expect(value.snapshot().phase).toBe('signed-out');
      const kept = value.snapshot();
      const phases: string[] = [];
      value.subscribe(() => phases.push(value.snapshot().phase));
      body = next; reads = 0;
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      return { value, kept, phases, reads: () => reads };
    }
    it('keeps the form and its code step when nobody signed in meanwhile', async () => {
      const { value, kept, phases, reads } = await returningSignIn(signedOut);
      await vi.waitFor(() => expect(reads()).toBeGreaterThan(0));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(phases).toEqual([]);
      expect(value.snapshot()).toBe(kept);
    });
    it('moves on when the person signed in from another tab', async () => {
      const { value } = await returningSignIn(snapshot());
      await vi.waitFor(() => expect(value.snapshot().phase).toBe('choose'));
    });
  });
});

describe('identity protocol entry', () => {
  it('enrollment links carry only one canonical selector and capture/remove it before networking', async () => {
    const origin = window.location.origin;
    const url = emailEnrollmentUrl(origin, { kind: 'invitation', id: WA });
    expect(parseEmailEnrollmentLanding(url)).toMatchObject({ kind: 'enrollment', enrollment: { kind: 'invitation', id: WA } });
    for (const suffix of [`#invitation=${WA}&platform=${WB}`, '#invitation=bad', `?email=person@example.com#invitation=${WA}`]) {
      expect(parseEmailEnrollmentLanding(`${origin}/sign-in${suffix}`)).toEqual({ kind: 'invalid' });
    }
    window.history.replaceState(null, '', url);
    const fetch = vi.fn<ApiTransport>(async () => {
      expect(window.location.hash).toBe('');
      return Response.json(snapshot());
    });
    const value = entry(fetch); await value.refresh();
    expect(value.enrollment).toEqual({ kind: 'invitation', id: WA });
    expect(value.snapshot().phase).toBe('invitation');
  });
  it('invalid enrollment does not silently become ordinary login', async () => {
    window.history.replaceState(null, '', '/sign-in#invitation=bad');
    const fetch = vi.fn<ApiTransport>(); const value = entry(fetch);
    await value.refresh(); expect(value.snapshot().phase).toBe('invalid-link'); expect(fetch).not.toHaveBeenCalled();
  });
  it('joins only after explicit intent using a fresh session and never chooses a workspace', async () => {
    window.history.replaceState(null, '', emailEnrollmentUrl(window.location.origin, { kind: 'invitation', id: WB }));
    window.sessionStorage.setItem(tabSelectionKey({ principalId: A, sessionId: SA }), WA);
    const calls: { path: string; headers: Headers; body?: BodyInit | null }[] = [];
    const value = entry(async (input, init) => {
      calls.push({ path: String(input), headers: new Headers(init?.headers), body: init?.body });
      return String(input) === ACCEPT_INVITATION_PATH ? new Response(null, { status: 200 }) : Response.json(snapshot());
    });
    await value.refresh(); expect(value.snapshot().phase).toBe('invitation');
    expect(calls).toHaveLength(1);
    await value.joinInvitation();
    const accept = calls.find(call => call.path === ACCEPT_INVITATION_PATH)!;
    expect(accept.headers.get(WORKSPACE_SESSION_HEADER)).toBe(SA);
    expect(accept.headers.has(WORKSPACE_SELECTION_HEADER)).toBe(false);
    expect(accept.headers.has(EMAIL_ENROLLMENT_HEADERS.id)).toBe(false);
    expect(JSON.parse(String(accept.body))).toEqual({ invitationId: WB });
    expect(value.snapshot().phase).toBe('choose'); expect(value.snapshot().runtime).toBeNull();
    expect(window.location.pathname).toBe('/'); expect(value.enrollment).toBeUndefined();
  });
  it('session replacement or failed acceptance cannot silently join under another person', async () => {
    window.history.replaceState(null, '', emailEnrollmentUrl(window.location.origin, { kind: 'invitation', id: WB }));
    let changed = false; let accepts = 0;
    const value = entry(async input => {
      if (String(input) === ACCEPT_INVITATION_PATH) { accepts++; return new Response(null, { status: 403 }); }
      return Response.json(snapshot(null, changed ? B : A, changed ? SB : SA));
    });
    await value.refresh(); changed = true; await value.joinInvitation();
    expect(accepts).toBe(0); expect(value.snapshot().phase).toBe('invitation');
    await value.joinInvitation();
    expect(accepts).toBe(1); expect(value.snapshot().phase).toBe('invitation');
    expect(value.snapshot().runtime).toBeNull(); expect(value.enrollment?.kind).toBe('invitation');
  });
  it('platform verification never calls invitation acceptance and non-hosted enrollment refuses', async () => {
    window.history.replaceState(null, '', emailEnrollmentUrl(window.location.origin, { kind: 'platform', id: WB }));
    const fetch = vi.fn<ApiTransport>(async () => Response.json(snapshot()));
    const value = entry(fetch); await value.refresh(); await value.signedIn();
    expect(value.snapshot().phase).toBe('choose');
    expect(fetch.mock.calls.some(([path]) => String(path) === ACCEPT_INVITATION_PATH)).toBe(false);
    window.history.replaceState(null, '', emailEnrollmentUrl(window.location.origin, { kind: 'invitation', id: WB }));
    const local = entry(async () => Response.json({ mode: 'standalone' }));
    await local.refresh(); expect(local.snapshot().phase).toBe('invalid-link');
  });
  it('request/verify use the same enrollment and no workspace/session selection; logout is session-bound', async () => {
    const calls: { input: string; init: RequestInit }[] = [];
    const auth = createBrowserAuth(async (input, init) => { calls.push({ input: String(input), init: init ?? {} }); return new Response(null, { status: 200 }); });
    const enrollment = { kind: 'platform' as const, id: WA };
    await auth.request('person@example.com', { enrollment });
    await auth.verify('person@example.com', '123456', { enrollment });
    await auth.logout(SA);
    expect(calls.map(call => call.input)).toEqual([EMAIL_CODE_PATHS.request, EMAIL_CODE_PATHS.verify, EMAIL_CODE_PATHS.logout]);
    for (const call of calls.slice(0, 2)) {
      const headers = new Headers(call.init.headers);
      expect(headers.get(EMAIL_ENROLLMENT_HEADERS.kind)).toBe('platform');
      expect(headers.get(EMAIL_ENROLLMENT_HEADERS.id)).toBe(WA);
      expect(headers.has(WORKSPACE_SELECTION_HEADER)).toBe(false); expect(headers.has(WORKSPACE_SESSION_HEADER)).toBe(false);
    }
    const logout = new Headers(calls[2]?.init.headers);
    expect(logout.get(WORKSPACE_SESSION_HEADER)).toBe(SA); expect(logout.has(EMAIL_ENROLLMENT_HEADERS.id)).toBe(false);
  });
});
