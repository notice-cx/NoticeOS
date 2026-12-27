import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, ArrowLeft, Bell, ChevronRight, Clock3, Pause, Plus, Repeat2, Settings2 } from 'lucide-react';
import { WorkflowLead } from './WorkflowLead';
import { PropertyFavicon } from '@/components/PropertyFavicon';
import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { AnalysisRunbook, CreateAnalysisWorkflow } from '@shared/analysis-workflows';
import { PageHeader } from '@/components/PageHeader';
import { ReadingColumn } from '@/components/surface/SectionLayout';
import { ReadFailed } from '@/components/ReadFailed';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { fieldClass } from '@/components/ui/field';
import { useCachedSite } from '@/hooks/useSiteIcons';
import { useWall } from '@/hooks/useWall';
import { useBrowserContext, useOwnerMutation, useTowerApi } from '@/lib/browser-context';
import { SavedAnalysisWorkflow, RunbookSteps } from './SavedAnalysisWorkflow';
import { WAITING_REASON } from './WaitingRun';
import { ANALYSIS_QUERY, WEEKDAYS, analysisWorkflowHref, triggerLabel, useAnalysisRequestKey } from './analysis-workflow-links';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const MAX_ASSETS = 8;

export function AnalysisWorkflows() {
  const [search, setSearch] = useSearchParams();
  const workflow = search.get('workflow');
  const run = search.get('run');
  const valid = (workflow === null || UUID.test(workflow)) && (run === null || (workflow !== null && UUID.test(run)));
  const { workspaceRole } = useBrowserContext();
  const writable = workspaceRole === 'owner' || workspaceRole === 'operator';
  const [creating, setCreating] = useState(false);
  const api = useTowerApi();
  const query = useQuery({ queryKey: ANALYSIS_QUERY, enabled: valid, queryFn: ({ signal }) => api.fetchAnalysisWorkflows(signal), retry: false });
  const siteFor = useCachedSite();
  const runbooks = query.data?.runbooks ?? [];
  const open = (id: string, runId?: string) => {
    const next = new URLSearchParams({ workflow: id });
    if (runId) next.set('run', runId);
    setSearch(next);
  };

  const create = writable && !creating && runbooks.length > 0 && !query.isError
    ? <Button className="min-h-11" onClick={() => setCreating(true)}><Plus aria-hidden />Create workflow</Button>
    : null;
  return <div className="workspace-page">
    <PageHeader title="Workflows" actions={workflow || run ?
      <Button asChild variant="outline"><Link to="/workflows"><ArrowLeft aria-hidden />All workflows</Link></Button> :
      null} />
    <ReadingColumn className="flex flex-col gap-6">
    {!valid ? <p role="status" data-status-for="link:analysis-run" className="text-sm text-muted-foreground">This workflow or run link is invalid.</p>
      : workflow ? <SavedAnalysisWorkflow key={workflow} id={workflow} runId={run} runbooks={runbooks} writable={writable} open={open} />
        : query.isError ? <ReadFailed title="Couldn’t load analysis workflows" subject="read:analysis-workflows" error={query.error} retrying={query.isFetching} onRetry={() => void query.refetch()} />
          : !query.data ? <p role="status" data-status-for="read:analysis-workflows" className="text-sm text-muted-foreground">Loading workflows…</p> : <>
            {creating && writable ? <NewAnalysisWorkflow runbooks={runbooks} onCancel={() => setCreating(false)} onCreated={(id) => {
              setCreating(false);
              open(id);
            }} /> : <section aria-labelledby="saved-workflows" className="space-y-3">
              <WorkflowLead id="saved-workflows" action={create}
                answer={query.data.workflows.length ? 'Saved workflows' : 'No saved workflows'}
                detail={query.data.workflows.length ? undefined
                  : create ? 'A workflow can check search traffic or visibility in AI answers once or every week.'
                    : writable ? 'No templates are available.' : 'A workspace owner or operator can create a workflow.'} />
              {query.data.workflows.length > 0 && <ul className="divide-y divide-border border-t border-border">
                {query.data.workflows.map(item => {
                  const first = item.assetIds[0];
                  const site = first ? siteFor(first) : null;
                  const book = runbooks.find(entry => entry.id === item.template);
                  const waiting = query.data.waiting.find(entry => entry.workflowId === item.id);
                  const Status = !item.enabled ? Pause : item.trigger.kind === 'weekly' ? Repeat2 : Clock3;
                  return <li key={item.id}>
                    <Link to={analysisWorkflowHref(item.id)} aria-label={item.name} aria-describedby={item.id}
                      className="group grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-4 md:grid-cols-[auto_minmax(0,1fr)_minmax(0,0.9fr)_auto] hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring">
                      {first && <PropertyFavicon domain={first} displayName={site?.displayName ?? first} icons={site?.icons} className="size-9" />}
                      <span className="min-w-0 wrap-anywhere">
                        <span className="block font-semibold tracking-tight group-hover:underline">{item.name}</span>
                        <span className="text-xs text-muted-foreground">{book?.title}</span>
                      </span>
                      <ChevronRight aria-hidden className="size-4 text-muted-foreground md:col-start-4 md:row-start-1" />
                      <span id={item.id} className="col-span-2 col-start-2 flex flex-col gap-1 text-sm wrap-anywhere text-muted-foreground md:col-span-1 md:col-start-3 md:row-start-1">
                        <span className="inline-flex items-center gap-1.5"><Status className="size-3.5 shrink-0" aria-hidden />
                          {!item.enabled && 'Paused · '}{triggerLabel(item.trigger)}</span>
                        <span className="text-xs">{item.assetIds.map(id => siteFor(id)?.displayName ?? id).join(', ')}</span>
                        {waiting && <span className="text-xs text-foreground"><strong className="font-semibold">{waiting.retryOf ? 'Retry waiting' : 'Run waiting'}</strong> · {WAITING_REASON[waiting.reason]}</span>}
                      </span>
                    </Link>
                  </li>;
                })}
              </ul>}
            </section>}
          </>}
    <nav aria-label="Workflow destinations" className="flex flex-wrap gap-1 border-t border-border pt-3">
      <Button asChild variant="ghost"><Link to="/workflows?activity=1"><Activity aria-hidden />Workflow activity</Link></Button>
      <Button asChild variant="ghost"><Link to="/health/operations"><Settings2 aria-hidden />Background operations</Link></Button>
      <Button asChild variant="ghost"><Link to="/settings/notifications"><Bell aria-hidden />Notifications</Link></Button>
    </nav>
    </ReadingColumn>
  </div>;
}

function NewAnalysisWorkflow({ runbooks, onCancel, onCreated }: { runbooks: readonly AnalysisRunbook[]; onCancel: () => void; onCreated: (id: string) => void }) {
  const api = useTowerApi();
  const cache = useQueryClient();
  const wall = useWall();
  const [template, setTemplate] = useState(runbooks[0]?.id);
  const book = runbooks.find(item => item.id === template);
  const [name, setName] = useState(book?.title ?? '');
  const [filter, setFilter] = useState('');
  const [assetIds, setAssetIds] = useState<string[]>([]);
  const [weekly, setWeekly] = useState(false);
  const [weekday, setWeekday] = useState(1);
  const [time, setTime] = useState('09:00');
  const timeZone = wall.data?.osTimeZone;
  const requestKey = useAnalysisRequestKey();
  const save = useOwnerMutation({
    mutationFn: (value: CreateAnalysisWorkflow) => api.createAnalysisWorkflow(value, requestKey.for(value)),
    onSuccess: ({ workflow }) => {
      void cache.invalidateQueries({ queryKey: ANALYSIS_QUERY });
      onCreated(workflow.id);
    },
  });
  const assets = wall.data?.assets.filter(asset => asset.status !== 'retired') ?? [];
  const selected = assets.filter(asset => assetIds.includes(asset.id)).map(asset => asset.id);
  const searchable = assets.length > MAX_ASSETS;
  const matches = searchable ? assets.filter(asset => `${asset.displayName} ${asset.id}`.toLowerCase().includes(filter.trim().toLowerCase())) : assets;
  const canSave = !!book && !!name.trim() && selected.length > 0 && (!weekly || (!!timeZone && /^\d\d:\d\d$/u.test(time)));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || !template || save.isPending) return;
    const [hour = 0, minute = 0] = time.split(':').map(Number);
    save.mutate({ name: name.trim(), template, assetIds: selected, trigger: weekly && timeZone ? { kind: 'weekly', weekday, hour, minute, timeZone } : { kind: 'manual' } });
  }

  return <form className="space-y-5 py-2" onSubmit={submit} aria-label="Create workflow">
    <h2 className="text-lg font-semibold">Create workflow</h2>
    <div className="grid gap-3 md:grid-cols-2">
      <label className="grid gap-1 text-sm">Template * <select required className={fieldClass} value={template} onChange={event => {
        const next = runbooks.find(item => item.id === event.target.value);
        if (!next) return;
        if (name === book?.title || !name.trim()) setName(next.title);
        setTemplate(next.id);
      }}>{runbooks.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
      <label className="grid gap-1 text-sm">Workflow name * <input required className={fieldClass} maxLength={120} value={name} onChange={event => setName(event.target.value)} /></label>
    </div>
    {book ? <>
      <RunbookSteps book={book} collapsed />
    </> : null}
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Products * · {selected.length} selected</legend>
      {searchable && <input type="search" aria-label="Find products" placeholder="Find products…" className={fieldClass + ' w-full'} value={filter}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault(); }}
        onChange={event => setFilter(event.target.value)} />}
      {wall.isError ? <div className="flex items-center gap-2 text-sm"><span>Couldn’t load products.</span><Button type="button" variant="outline" size="sm" onClick={() => void wall.refetch()}>Try again</Button></div> :
        !wall.data ? <p role="status" data-status-for="read:analysis-assets" className="text-sm text-muted-foreground">Loading products…</p> : !assets.length ? <p className="text-sm"><Link className="underline" to="/assets">Add a product</Link> before creating a workflow.</p> :
        !matches.length ? <p className="text-sm text-muted-foreground">No matching products.</p> :
          <div className="grid max-h-60 gap-1 overflow-y-auto p-1 sm:grid-cols-2">{matches.map(asset => <label key={asset.id} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 text-sm wrap-anywhere hover:bg-muted has-checked:bg-accent-soft has-disabled:cursor-not-allowed has-disabled:opacity-60 has-focus-visible:ring-2 has-focus-visible:ring-ring">
            <Checkbox value={asset.id} checked={assetIds.includes(asset.id)} disabled={selected.length >= MAX_ASSETS && !assetIds.includes(asset.id)}
              onChange={event => setAssetIds(event.target.checked ? [...assetIds, asset.id] : assetIds.filter(id => id !== asset.id))} />
            <PropertyFavicon domain={asset.id} displayName={asset.displayName} icons={asset.icons} className="size-5" />{asset.displayName}
          </label>)}</div>}
      {searchable && <p className="text-sm text-muted-foreground">
        {selected.length ? 'Selected · ' + selected.map(id => assets.find(asset => asset.id === id)?.displayName ?? id).join(', ') : `Select up to ${MAX_ASSETS} products.`}
      </p>}
    </fieldset>
    <div className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1 text-sm">Trigger <select className={fieldClass} value={weekly ? 'weekly' : 'manual'} onChange={event => setWeekly(event.target.value === 'weekly')}>
        <option value="manual">Manual</option><option value="weekly">Weekly</option>
      </select></label>
      {weekly ? <>
        <label className="grid gap-1 text-sm">Day <select className={fieldClass} value={weekday} onChange={event => setWeekday(Number(event.target.value))}>
          {WEEKDAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}
        </select></label>
        <label className="grid gap-1 text-sm">Time * <input type="time" required className={fieldClass} value={time} onChange={event => setTime(event.target.value)} /></label>
        <p className="self-center text-sm text-muted-foreground">{timeZone ?? 'Workspace time zone unavailable'}</p>
      </> : null}
    </div>
    {save.isError ? <p role="alert" className="text-sm text-error">{save.error.message}</p> : null}
    <div className="flex gap-2">
      <Button type="submit" disabled={!canSave || save.isPending}>{save.isPending ? 'Saving…' : 'Save workflow'}</Button>
      <Button type="button" variant="ghost" onClick={onCancel} disabled={save.isPending}>Cancel</Button>
    </div>
  </form>;
}
