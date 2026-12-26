import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportUse } from '@/lib/sign-in-use';
import type { BrowserEntry, BrowserEntryState } from '@/lib/browser-entry';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../../../scripts/browser-request-policy.mjs';

const SESSION = '33333333-3333-4333-8333-333333333333', OTHER = '44444444-4444-4444-8444-444444444444';
const WORKSPACE = '55555555-5555-4555-8555-555555555555';
const signedIn = (sessionId: string | null, extra = {}) => ({ phase: 'ready', runtime: { owner: { mode: 'hosted', workspaceId: WORKSPACE } },
  session: { mode: 'hosted', session: sessionId && { principalId: OTHER, sessionId, expiresAt: '2099-01-01T00:00:00.000Z' }, ...extra } }) as unknown as BrowserEntryState;

const stops: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { for (const stop of stops.splice(0)) stop(); vi.useRealTimers(); });

/** A page at an address, opened or reloaded, with a person who can act on it. */
function open({ path = '/east', type = 'navigate', state = signedIn(SESSION), agentQuery, answer = async () => new Response(null, { status: 204 }) }: {
  path?: string; type?: string; state?: BrowserEntryState; agentQuery?: string; answer?: (signal: AbortSignal) => Promise<Response>;
} = {}) {
  const actions = new Map<string, (event: { isTrusted: boolean }) => void>();
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const page = { document, addEventListener: actions.set.bind(actions), removeEventListener: actions.delete.bind(actions), location: { pathname: path }, performance: { getEntriesByType: () => [{ type }] } };
  let current = state, told: () => void = () => {};
  const fetch = vi.fn((_input: unknown, init?: RequestInit) => answer(init!.signal!));
  const entry = { fetch, agentQuery, snapshot: () => current, subscribe: (listener: () => void) => { told = listener; return () => { told = () => {}; }; } } as unknown as BrowserEntry;
  stops.push(reportUse(entry, page as unknown as Window));
  const settle = () => vi.advanceTimersByTimeAsync(0);
  return { fetch, settle,
    async become(next: BrowserEntryState) { current = next; told(); await settle(); },
    async act(name: string, isTrusted = true) { actions.get(name)?.({ isTrusted }); await settle(); },
    async look(visibilityState: string) { document.visibilityState = visibilityState; document.dispatchEvent(new Event('visibilitychange')); await settle(); },
  };
}

it('reports a page that a person opened, once it knows who is signed in', async () => {
  const { fetch, become, settle } = open({ state: signedIn(null) });
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  await become(signedIn(SESSION));
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/session', expect.objectContaining({ method: 'POST',
    headers: { [WORKSPACE_SESSION_HEADER]: SESSION, [WORKSPACE_SELECTION_HEADER]: WORKSPACE } }));
});
it('reports at most once an hour, however much the person does', async () => {
  const { fetch, act } = open();
  for (const name of ['pointerdown', 'keydown', 'wheel']) await act(name);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(fetch, 'time alone reports nothing').toHaveBeenCalledTimes(1);
  await act('wheel');
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('does not take a reload, a timer or a script for a person', async () => {
  const { fetch, act, become, settle } = open({ type: 'reload' });
  await settle(); await become(signedIn(SESSION)); await act('pointerdown', false); await act('pointermove'); await act('scroll');
  await vi.advanceTimersByTimeAsync(8 * 86_400_000);
  expect(fetch).not.toHaveBeenCalled();
  await act('pointerdown');
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('leaves a page in the background alone until the person comes back to it', async () => {
  const { fetch, look } = open({ type: 'reload' });
  await look('hidden');
  expect(fetch).not.toHaveBeenCalled();
  await look('visible');
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each([['the TV dashboard', { path: '/wall' }], ['the TV dashboard of a workspace', { path: '/east/wall' }],
  ['the TV dashboard with a slash at the end', { path: '/east/wall/' }], ['the TV dashboard in capital letters', { path: '/Wall' }],
  ['the page that connects an agent', { path: '/agent-access', agentQuery: 'signed' }]])('counts only a person\'s action on %s', async (_name, options) => {
  const { fetch, look, act } = open(options);
  await look('hidden'); await look('visible');
  await vi.advanceTimersByTimeAsync(8 * 86_400_000);
  expect(fetch).not.toHaveBeenCalled();
  await act('keydown');
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('reports nothing in a backup preview or without sign-in', async () => {
  for (const state of [signedIn(SESSION, { backupPreview: true }), { phase: 'ready', runtime: null, session: { mode: 'standalone' } } as unknown as BrowserEntryState]) {
    const { fetch, act } = open({ state });
    await act('pointerdown');
    expect(fetch).not.toHaveBeenCalled();
  }
});
it('tries again a minute after a failure, when the person does something', async () => {
  let status = 503;
  const { fetch, act, settle } = open({ answer: async () => new Response(null, { status }) });
  await settle(); status = 204; await act('keydown');
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000); await act('keydown');
  expect(fetch).toHaveBeenCalledTimes(2);
});
describe('a use that was not reported in time', () => {
  /** Days later the display goes off and on, and the page asks the server again because the sign-in should end. */
  async function daysLater({ look, become }: ReturnType<typeof open>) {
    await vi.advanceTimersByTimeAsync(6 * 86_400_000);
    await look('hidden'); await look('visible');
    await become(signedIn(SESSION));
  }
  it('is never reported later, after a second click within the hour', async () => {
    const page = open({ path: '/east/wall' });
    await page.act('pointerdown');
    await vi.advanceTimersByTimeAsync(300_000);
    await page.act('pointerdown');
    await daysLater(page);
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });
  it('is never reported later, after a failure', async () => {
    const page = open({ path: '/east/wall', answer: async () => new Response(null, { status: 503 }) });
    await page.act('pointerdown');
    await daysLater(page);
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });
  it('is still reported within the hour', async () => {
    let status = 503;
    const { fetch, become, settle } = open({ answer: async () => new Response(null, { status }) });
    await settle(); status = 204;
    await vi.advanceTimersByTimeAsync(60_000);
    await become(signedIn(SESSION));
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await become(signedIn(SESSION));
    expect(fetch, 'and once is enough').toHaveBeenCalledTimes(2);
  });
});
it('drops an answer that would arrive after the person signed out', async () => {
  const signals: AbortSignal[] = [];
  const { become } = open({ answer: signal => { signals.push(signal); return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('left'))); }); } });
  expect(signals.map(signal => signal.aborted)).toEqual([false]);
  await become(signedIn(null));
  expect(signals.map(signal => signal.aborted)).toEqual([true]);
});
