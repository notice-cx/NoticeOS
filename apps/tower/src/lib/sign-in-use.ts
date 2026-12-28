import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../../../../scripts/browser-request-policy.mjs';
import type { BrowserEntry } from './browser-entry';
import { isTvDashboard } from './workspace-path';

/** One tab reports use at most once an hour, and never a use that is older than
 * that: the server counts 7 days from the report, so an old click must not go
 * out days later with a change that the page makes by itself. */
const HOUR = 3_600_000;
/** How long it waits after a failure. */
const RETRY = 60_000;
const ACTIONS = ['pointerdown', 'keydown', 'wheel'] as const;

/** Tells the server when a person uses Notice in this tab, which keeps them
 * signed in. Use is a click, a tap, a key or a scroll, and opening the page or
 * coming back to it. Reads that the page repeats by itself are not use, and
 * neither is a reload, because the TV dashboard reloads itself. The TV dashboard
 * and the page that connects an agent can also open with nobody there, so on
 * those two only a person's action counts. */
export function reportUse(entry: BrowserEntry, page: Window): () => void {
  const opensByItself = () => entry.agentQuery !== undefined || isTvDashboard(page.location.pathname);
  const looksAtIt = () => page.document.visibilityState === 'visible' && !opensByItself();
  const [navigation] = page.performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  // The time of the last use that the server does not have. It is kept, because
  // the page opens before it knows who is signed in.
  let used = navigation?.type !== 'reload' && looksAtIt() ? Date.now() : null;
  let next = 0;
  let sending: { sessionId: string; abort: AbortController } | null = null;
  const signIn = () => {
    const { session } = entry.snapshot();
    return session?.mode === 'hosted' && !session.backupPreview ? session.session : null;
  };
  async function report() {
    const sessionId = signIn()?.sessionId;
    // An answer sets the cookie, so none may arrive after this sign-in was left.
    if (sending && sending.sessionId !== sessionId) sending.abort.abort();
    if (used === null || Date.now() - used >= HOUR || sending || !sessionId || Date.now() < next) return;
    const owner = entry.snapshot().runtime?.owner;
    const sent = sending = { sessionId, abort: new AbortController() };
    const reported = used;
    used = null;
    try {
      const response = await entry.fetch('/api/session', { method: 'POST', headers: { [WORKSPACE_SESSION_HEADER]: sessionId,
        ...(owner?.mode === 'hosted' ? { [WORKSPACE_SELECTION_HEADER]: owner.workspaceId } : {}) },
        credentials: 'same-origin', mode: 'same-origin', cache: 'no-store',
        signal: AbortSignal.any([sent.abort.signal, AbortSignal.timeout(10_000)]) });
      if (!response.ok) throw new Error('Use was not saved.');
      next = Date.now() + HOUR;
    } catch {
      used ??= reported;
      next = Date.now() + RETRY;
    } finally { sending = null; }
  }
  const act = (event: Event) => { if (event.isTrusted) { used = Date.now(); void report(); } };
  const show = () => { if (looksAtIt()) { used = Date.now(); void report(); } };
  for (const name of ACTIONS) page.addEventListener(name, act, { capture: true, passive: true });
  page.document.addEventListener('visibilitychange', show);
  const unsubscribe = entry.subscribe(() => void report());
  void report();
  return () => {
    for (const name of ACTIONS) page.removeEventListener(name, act, { capture: true });
    page.document.removeEventListener('visibilitychange', show);
    unsubscribe();
    sending?.abort.abort();
  };
}
