import { useEffect, useState } from 'react';
import { OwnedDesk } from '@/BrowserEntry';
import { EmptyState } from '@/components/EmptyState';
import { Button } from '@/components/ui/button';
import { ObservationTime } from '@/hooks/useNow';
import { BootSplashDismiss } from '@/lib/boot-splash';
import { createBrowserRuntime } from '@/lib/browser-runtime';
import { APP_RELEASE_HEADER, compiledAppRelease } from '@shared/app-release';
import { parseAlertHistoryQuery, type AlertHistoryPayload } from '@shared/alert-history';
import type { FinancialsPayload } from '@shared/financials';
import { withBoard } from './reports';
import { createSampleWork } from './work';
import { Trial, panels } from './Trial';
import { SampleTour, SamplePanels } from '@/lib/browser-context';
import { clearTour, DemoTour } from './DemoTour';

interface Reports {
  cutoff: string;
  workspaceId: string;
  reads: Record<string, unknown>;
}

async function load(path: string, signal: AbortSignal) {
  const response = await fetch(path, { signal, credentials: 'omit', redirect: 'error', cache: 'no-store' });
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw Error();
  return response.json();
}

export function readReport(reads: Reports['reads'], url: URL): Response {
  const { pathname, search, searchParams } = url;
  const key = pathname + search;
  // The sample keeps only what opening a run adds to the list.
  if (pathname === '/api/workflows') return Response.json({ ...reads[pathname] as object, ...reads[key] as object | undefined });
  if (Object.hasOwn(reads, key)) return Response.json(reads[key]);
  if (pathname === '/api/financials') {
    const { periods } = reads[pathname] as FinancialsPayload;
    return Response.json({ error: 'period_not_found', periods }, { status: 404 });
  }
  if (pathname === '/api/alerts/history') {
    const history = reads[pathname] as AlertHistoryPayload;
    const { severity, asset, offset, limit, malformed } = parseAlertHistoryQuery(searchParams);
    const all = history.rows.filter(row => (!severity || row.flag.severity === severity) && (!asset || row.asset.id === asset));
    const total = all.length;
    if (malformed) return Response.json({ error: 'page_malformed', total, limit }, { status: 400 });
    const rows = all.slice(offset, offset + limit);
    return Response.json({ rows, total, offset, limit, hasMore: offset + rows.length < total, generatedAt: history.generatedAt });
  }
  // All product tabs can read the full report. An unknown path never falls
  // through to the tenant API.
  if (Object.hasOwn(reads, pathname)) return Response.json(reads[pathname]);
  return Response.json({ message: 'This report has no sample data.' }, { status: 404 });
}

async function openSample(signal: AbortSignal) {
  const catalog = await load('/demo/data/public', signal);
  if (catalog.visitor !== true || !Array.isArray(catalog.assets) || !catalog.assets.length) throw Error();
  const { reads, cutoff, workspaceId }: Reports = await load('/assets/sample-reports.json', signal);
  signal.throwIfAborted();
  const now = Date.parse(cutoff);
  if (!Number.isFinite(now) || !reads['/api/wall'] ||
    !catalog.assets.every(({ id }: { id: string }) => Object.hasOwn(reads, '/api/assets/' + id))) throw Error();

  const work = createSampleWork(() => { void runtime.queries.invalidateQueries(); }, now);
  const release = compiledAppRelease();
  async function report(url: URL) {
    const report = reads[url.pathname];
    if (report && Object.hasOwn(reads, url.pathname) && (url.pathname === '/api/wall' || url.pathname.startsWith('/api/assets/'))) {
      return Response.json(withBoard(url.pathname, report, await work.projects(), cutoff));
    }
    return readReport(reads, url);
  }
  // Never forward visitor requests to a signed-in workspace, even on a miss.
  const runtime = createBrowserRuntime<(keepalive: boolean) => Promise<void>>({
    mode: 'demo', workspaceId, clientGeneration: 1,
  }, {
    origin: location.origin, localSample: true, storage: null,
    sendAnswer: (_api, send, keepalive) => send(keepalive),
    async fetch(input, init) {
      if (!(input instanceof URL)) throw Error();
      const reply = await work.request(input, init) ?? ((init?.method ?? 'GET') === 'GET'
        ? await report(input) : Response.json({ message: 'This setting is read-only in the demo.' }, { status: 403 }));
      if (release) reply.headers.set(APP_RELEASE_HEADER, release);
      return reply;
    },
  });
  return { work, runtime, now };
}

export function DemoWorkspace() {
  const [sample, setSample] = useState<Awaited<ReturnType<typeof openSample>>>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let retire: (() => void) | undefined;
    void openSample(controller.signal).then(result => {
      if (controller.signal.aborted) return result.runtime.retire();
      retire = result.runtime.retire;
      setSample(result);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => { controller.abort(); retire?.(); };
  }, []);
  if (failed) return <main className="mx-auto max-w-xl p-6">
    <BootSplashDismiss />
    <EmptyState title="The demo workspace couldn’t open" hint="Reload to try again." />
    <Button onClick={() => location.reload()}>Reload</Button>
  </main>;
  if (!sample) return null;
  return <ObservationTime.Provider value={sample.now}>
    <Trial.Provider value={sample.work}>
      <SamplePanels.Provider value={panels}>
        <SampleTour.Provider value={DemoTour}>
          <OwnedDesk runtime={sample.runtime} label="Notice demo" slug="demo" sampleTasks={sample.work.api}
            resetSample={() => {
              sample.runtime.retire();
              sample.work.reset();
              clearTour();
              location.replace('/demo');
            }} />
        </SampleTour.Provider>
      </SamplePanels.Provider>
    </Trial.Provider>
  </ObservationTime.Provider>;
}
