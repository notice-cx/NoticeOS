import { Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router-dom';
import { toast } from 'sonner';
import cloudWordmark from './notice-wordmark.svg';
import sampleRoute from './trail.webp';
import { ArrowRight, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BrandLockup } from '@/components/BrandLockup';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/EmptyState';
import { AppToaster } from '@/lib/toaster';
import { BrowserRuntimeProvider, type BrowserContextValue } from '@/lib/browser-context';
import { captureBrowserLanding, createBrowserEntry, type BrowserEntry as Entry } from '@/lib/browser-entry';
import { demoVisitBase } from '@/lib/demo-visit';
import { usesWorkspacePaths } from '@/lib/workspace-path';
import { demoViewer } from '@shared/demo-viewer';
import { createTowerRouter } from '@/App';
import { StatusBanner } from '@/components/surface/StatusBanner';
import { RouterNavigationProgress } from '@/components/NavigationProgress';
import { lazyPart } from '@/lib/lazy-route';
import { RouteLoadFailure, RouteLoading } from '@/components/RouteLoading';
import { BootSplashDismiss } from '@/lib/boot-splash';
import { parseAgentAccessLanding } from '../../../scripts/agent-access.mjs';

const SignInRoute = lazyPart(
  () => import('@/routes/SignInRoute').then(module => module.SignInRoute),
  { failure: () => <RouteLoadFailure /> },
).Component;
const AgentAccessRoute = lazyPart(
  () => import('@/routes/AgentAccessRoute').then(module => module.AgentAccessRoute),
  { failure: () => <RouteLoadFailure /> },
).Component;

declare const __NOTICEOS_CUSTOMER_DEVELOPMENT__: boolean | undefined;

export function BrowserEntry({ createEntry }: { createEntry: () => Entry }) {
  const [entry, setEntry] = useState<Entry | null>(null);
  useEffect(() => {
    const owned = createEntry();
    setEntry(owned);
    void owned.refresh();
    return () => owned.dispose();
  }, [createEntry]);
  // Nothing before the entry exists: the boot splash covers this first frame.
  return entry ? <EntryContent entry={entry} /> : null;
}
function EntryContent({ entry }: { entry: Entry }) {
  useEffect(() => {
    if (typeof __NOTICEOS_CUSTOMER_DEVELOPMENT__ === 'undefined' || !__NOTICEOS_CUSTOMER_DEVELOPMENT__) return;
    const release = entry.appRelease;
    const scope = new AbortController();
    let checking = false;
    const timer = window.setInterval(() => {
      if (checking || document.visibilityState !== 'visible' || release.snapshot() !== 'current') return;
      checking = true;
      void release.check(AbortSignal.any([scope.signal, AbortSignal.timeout(5000)]))
        .catch(() => {}).finally(() => { checking = false; });
    }, 5000);
    return () => { window.clearInterval(timer); scope.abort(); };
  }, [entry]);
  return <><AppUpdateNotice release={entry.appRelease} onReadRecovery={() => { void entry.snapshot().runtime?.queries.invalidateQueries(); }} /><EntryView entry={entry} /></>;
}
const reloadPage = () => window.location.reload();
const DISPLAY_RELOAD_KEY = 'noticeos:display-reload';
const DISPLAY_RELOAD_COOLDOWN = 60_000;

function allowDisplayReload(): boolean {
  try {
    const now = Date.now();
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(DISPLAY_RELOAD_KEY) ?? 'null');
    const previous = stored !== null && typeof stored === 'object' && 'at' in stored && 'attempts' in stored
      && typeof stored.at === 'number' && Number.isFinite(stored.at)
      && typeof stored.attempts === 'number' && Number.isSafeInteger(stored.attempts) && stored.attempts >= 0
      ? { at: stored.at, attempts: stored.attempts } : { at: 0, attempts: 0 };
    if (previous.attempts >= 3 || previous.at > 0 && now - previous.at < DISPLAY_RELOAD_COOLDOWN) return false;
    window.sessionStorage.setItem(DISPLAY_RELOAD_KEY, JSON.stringify({ at: now, attempts: previous.attempts + 1 }));
    return true;
  } catch {
    // Without persistent tab state, a document cannot bound repeated reloads.
    return false;
  }
}

export function AppUpdateNotice({ release, reload = reloadPage, onReadRecovery }: {
  release: Entry['appRelease']; reload?: () => void; onReadRecovery?: () => void;
}) {
  const state = useSyncExternalStore(release.subscribe, release.snapshot, release.snapshot);
  const reloading = useRef(false);
  const recoveryNotified = useRef(false);
  useEffect(() => {
    // Only the display route is disposable; /wall/edit and desk drafts stay open.
    if (state === 'read-only') {
      if (!recoveryNotified.current) { recoveryNotified.current = true; onReadRecovery?.(); }
      return;
    }
    recoveryNotified.current = false;
    if (state === 'current' || !/^\/(?:[a-z0-9-]+\/)?wall$/u.test(window.location.pathname)) return;
    let controller: AbortController | null = null;
    let closed = false;
    let checking = false;
    const check = () => {
      if (checking) return;
      checking = true;
      const attempt = new AbortController();
      controller = attempt;
      const timeout = window.setTimeout(() => attempt.abort(), 10_000);
      void release.displayRecovery(attempt.signal).then(result => {
        if (result === 'reload' && !closed && !attempt.signal.aborted && !reloading.current && allowDisplayReload()) { reloading.current = true; reload(); }
      }).catch(() => {}).finally(() => { window.clearTimeout(timeout); checking = false; });
    };
    if (state === 'changed') check();
    const interval = window.setInterval(check, 30_000);
    return () => { closed = true; window.clearInterval(interval); controller?.abort(); };
  }, [state, release, reload, onReadRecovery]);
  if (state === 'current' || state === 'read-only') return null;
  return <div className="fixed inset-x-3 bottom-3 z-50 mx-auto max-w-xl shadow-lg" data-app-update>
    <StatusBanner subject="app:release" lead={state === 'changed' ? 'Notice updated' : 'App version unavailable'}>
      <a className="font-medium text-foreground underline underline-offset-4" href={window.location.href}
        target="_blank" rel="noopener noreferrer">Open app in new tab</a>
    </StatusBanner>
  </div>;
}

function EntryView({ entry }: { entry: Entry }) {
  const state = useSyncExternalStore(entry.subscribe, entry.snapshot, entry.snapshot);
  const release = useSyncExternalStore(entry.appRelease.subscribe, entry.appRelease.snapshot, entry.appRelease.snapshot);
  useEffect(() => {
    if (state.phase === 'ready' && release === 'current' && /^\/(?:[a-z0-9-]+\/)?wall$/u.test(window.location.pathname)) {
      try { window.sessionStorage.removeItem(DISPLAY_RELOAD_KEY); } catch { /* The display can work without storage. */ }
    }
  }, [state.phase, release]);
  if (state.phase === 'ready' && state.runtime) {
    return <OwnedDesk key={state.runtime.ownerKey} runtime={state.runtime} label={state.label} entry={entry}
      slug={entry.workspacePaths && state.session?.mode === 'hosted' ? state.session.selectedWorkspace?.slug : undefined}
      role={state.session?.mode === 'hosted' ? state.session.selectedWorkspace?.role : undefined}
      backupPreview={state.session?.mode === 'hosted' ? state.session.backupPreview : undefined}
      googleSetupRequired={state.session?.mode === 'hosted' ? state.session.googleSetupRequired : undefined} />;
  }
  // The boot splash stays up through the session check and while the sign-in
  // or agent screen's code arrives (each dismisses it beside its own screen);
  // every other screen here dismisses it at once.
  if (release === 'current' && state.phase === 'signed-out' && typeof document !== 'undefined' &&
    document.location.pathname === '/' && document.querySelector('meta[name="notice-cloud"][content="demo"]')) {
    return <main className="mx-auto grid min-h-dvh w-full max-w-5xl content-center items-center gap-8 p-6 sm:p-10 md:grid-cols-2 md:gap-12 lg:gap-20">
      <div className="space-y-8 [&_input]:min-h-11 [&_button]:min-h-11">
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-3">
            <img className="w-28 min-[360px]:w-32 invert brightness-0 [.light_&]:invert-0" src={cloudWordmark} alt="Notice" />
            <span className="border-l pl-3 text-sm font-medium text-muted-foreground">Product Harness</span>
          </div>
          <p className="max-w-md text-pretty text-base leading-relaxed">Run your products with AI agents. See what changed, what worked and which decisions need you.</p>
        </div>
        <Suspense fallback={<RouteLoading />}><SignInRoute entry={entry} /><BootSplashDismiss /></Suspense>
      </div>
      <a href="/demo" aria-label="Explore the demo" className="group overflow-hidden rounded-2xl border bg-card focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring">
        <img className="h-28 w-full object-cover sm:h-44 md:h-72 lg:h-80" src={sampleRoute} alt="" />
        <div className="flex items-center justify-between gap-4 p-5">
          <div>
            <div className="text-lg font-semibold group-hover:underline">Explore the demo</div>
            <div className="mt-1 text-sm text-muted-foreground">Trail Notes and Pinwell · <span className="whitespace-nowrap">Sample data</span></div>
          </div>
          <ArrowRight aria-hidden className="size-5 shrink-0 text-accent-text" />
        </div>
      </a>
    </main>;
  }
  const holdSplash = release === 'current' && (state.phase === 'checking' || state.phase === 'signed-out' || state.phase === 'agent');
  const welcome = release === 'current' && state.phase !== 'checking' && state.phase !== 'agent';
  return <main className={cn("mx-auto grid min-h-dvh w-full content-center p-4 sm:p-6", welcome ? "max-w-4xl" : "max-w-md")}>
    {holdSplash ? null : <BootSplashDismiss />}
    <div className={cn(welcome && 'grid overflow-hidden rounded-panel border bg-card md:grid-cols-[minmax(0,1fr)_42%]')}>
      {welcome && <div className="relative h-28 sm:h-40 md:order-last md:h-auto md:min-h-96">
        <img src={sampleRoute} alt="" className="absolute inset-0 size-full object-cover object-[56%_50%]" />
      </div>}
      <div className={cn("flex min-w-0 flex-col justify-center gap-5", welcome && "p-5 sm:p-9")}>
        <BrandLockup className="self-start" />
        {release !== 'current' ? <EmptyState title="Waiting for app update…" /> : null}
        {state.phase === 'checking' && release === 'current' ? <EmptyState title="Checking your session…" /> : null}
        {state.phase === 'unavailable' && release === 'current' ? <>
          <h1 className="text-2xl font-semibold tracking-tight">Workspace unavailable</h1>
          <Button className="min-h-11 text-sm" onClick={() => void entry.refresh()}>Retry</Button>
        </> : null}
        {state.phase === 'signed-out' ? <Suspense fallback={<RouteLoading />}><SignInRoute entry={entry} /><BootSplashDismiss /></Suspense> : null}
        {state.phase === 'agent' && release === 'current' ? <Suspense fallback={<RouteLoading />}><AgentAccessRoute entry={entry} state={state} /><BootSplashDismiss /></Suspense> : null}
        {state.phase === 'invitation' ? <>
          <div className="space-y-2">
            <h1 className="text-2xl font-semibold tracking-tight">Join workspace</h1>
            <p className="text-sm leading-relaxed text-muted-foreground">Accept with the account that received the invitation.</p>
          </div>
          {state.label ? <span role="status" data-status-for="invitation" className="text-sm text-error">{state.label}</span> : null}
          <div className="grid gap-2">
            <Button className="min-h-11 text-sm" onClick={() => void entry.joinInvitation()}>Accept invitation</Button>
            <Button className="min-h-11 text-sm" variant="ghost" onClick={() => void entry.logout()}>Use another account</Button>
          </div>
        </> : null}
        {state.phase === 'invalid-link' ? <>
          <h1 className="text-2xl font-semibold tracking-tight">Sign-in link is invalid</h1>
          <p className="text-sm leading-relaxed text-muted-foreground">Open the latest link in your email or ask the sender for a new one.</p>
          <Button asChild className="min-h-11 text-sm" variant="outline"><a href="/sign-in">Sign in</a></Button>
        </> : null}
        {state.phase === 'choose' ? <>
          <h1 className="text-2xl font-semibold tracking-tight">{state.choices.length ? 'Choose a workspace' : 'No workspaces yet'}</h1>
          {state.choices.length === 0 ? <p className="text-sm leading-relaxed text-muted-foreground">
            Ask a workspace owner to invite the email address you used to sign in. Open the link in the invitation to join.
          </p> : <ul className="space-y-1">
            {state.choices.map(workspace => <li key={workspace.workspaceId}>
              <Button className="h-auto min-h-14 w-full gap-3 whitespace-normal px-2 py-2 text-left text-base disabled:opacity-100" variant="ghost"
                disabled={workspace.status !== 'active'} onClick={() => void entry.choose(workspace.workspaceId)}>
                <span aria-hidden className={cn("grid size-10 shrink-0 place-items-center rounded-control font-semibold uppercase",
                  workspace.status === 'active' ? "bg-accent-soft text-accent-text" : "bg-muted text-muted-foreground")}>
                  {Array.from(workspace.displayName.trim())[0]}
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className={cn("font-medium wrap-anywhere", workspace.status === 'active' ? "text-foreground" : "text-muted-foreground")}>
                    {workspace.displayName}
                  </span>
                  <span className={cn("text-sm font-normal text-muted-foreground", workspace.status === 'active' && "capitalize")}>
                    {workspace.status === 'active' ? workspace.role : workspace.status === 'provisioning' ? 'Getting ready' : 'Suspended'}
                  </span>
                </span>
                {workspace.status === 'active' && <ChevronRight aria-hidden />}
              </Button>
            </li>)}
          </ul>}
          {state.session?.mode === 'hosted' && state.session.nextCursor ? <Button variant="outline" className="min-h-11 text-sm" disabled={state.loadingMore} onClick={() => void entry.loadMore()}>
            {state.loadingMore ? 'Loading…' : 'More workspaces'}
          </Button> : null}
          <Button variant="ghost" className="min-h-11 self-start text-sm" onClick={() => void entry.logout()}>Sign out</Button>
        </> : null}
      </div>
    </div>
  </main>;
}

export function OwnedDesk({ runtime, label, entry, role, slug, backupPreview, googleSetupRequired, sampleTasks, resetSample }: {
  runtime: BrowserContextValue['runtime']; label: string | null;
  sampleTasks?: BrowserContextValue['sampleTasks'];
  resetSample?: BrowserContextValue['resetSample'];
  entry?: Entry;
  slug?: string;
  role?: 'owner' | 'operator' | 'viewer';
  backupPreview?: true;
  googleSetupRequired?: true;
}) {
  const [router, setRouter] = useState<ReturnType<typeof createTowerRouter> | null>(null);
  useEffect(() => {
    const owned = createTowerRouter(slug ? '/' + slug : undefined);
    setRouter(owned);
    return () => owned.dispose();
  }, [slug]);
  if (!router) return <main className="p-6"><EmptyState title="Opening workspace…" /></main>;
  return <BrowserRuntimeProvider value={{ runtime, workspaceLabel: label, sampleTasks, resetSample,
    workspaceRole: role, backupPreview, googleSetupRequired, refreshSession: entry?.refresh, revalidateSession: entry?.revalidate,
    switchWorkspace: runtime.owner.mode === 'hosted' ? entry?.switchWorkspace : undefined,
    logout: runtime.owner.mode === 'hosted' ? entry?.logout : undefined }}>
    <QueryClientProvider client={runtime.queries}><RouterProvider router={router} /><RouterNavigationProgress router={router} /><AppToaster /></QueryClientProvider>
  </BrowserRuntimeProvider>;
}

export function createPageEntryFactory() {
  const landing = captureBrowserLanding(window);
  const base = demoVisitBase();
  const agent = parseAgentAccessLanding(window.location.href);
  return () => createBrowserEntry({ origin: window.location.origin, fetch: window.fetch.bind(window), page: window, landing, agent,
    base: base === '/' ? undefined : base,
    workspacePaths: usesWorkspacePaths(),
    compiledDemoWorkspace: demoViewer()?.workspaceId,
    onRetire: () => toast.dismiss(),
  });
}
