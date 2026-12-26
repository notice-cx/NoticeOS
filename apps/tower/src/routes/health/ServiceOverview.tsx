import { Activity, ArrowUpRight, CircleHelp, HeartPulse, Radio, Timer, TriangleAlert } from 'lucide-react';
import { Link } from 'react-router-dom';
import { decidingRun, failingSiteNames, installedWorkflows, workflowState, workflowRunAge } from '@shared/workflows';
import { SCHEDULES_WAITING, utcRunReference } from '@shared/scheduled-jobs';
import type { IntegrationStatus } from '@shared/integration-status';
import { productCount } from '@shared/site-noun';
import { WorkflowStateLabel } from '@/components/WorkflowVisuals';
import { useWorkflows } from '@/hooks/useWorkflows';
import { useNow } from '@/hooks/useNow';
import { useWall } from '@/hooks/useWall';
import { withSystemIssues } from '@/lib/wall-system-state';
import { cn } from '@/lib/utils';
import '../../../public/brand/workspace.css';

export function ServiceOverview({ dataCurrent, degraded, unverified, setup, integrations, source, unread = [] }: {
  dataCurrent: boolean; degraded: number; unverified: number; setup: number; integrations: IntegrationStatus;
  source?: { label: string; to: string } | null;
  /** Each source a total elsewhere is a dash for, and where it is explained. */
  unread?: readonly { key: string; line: string; site: string; to: string }[];
}) {
  const query = useWorkflows();
  const now = useNow(5_000);
  // The OS's own problems, in the Wall's and Home's words: this page names
  // the same problem first, from the same derivation (`withSystemIssues`).
  const wall = useWall();
  const systemIssues = wall.data ? withSystemIssues([], wall.data.system, now).sort((a, b) => Number(b.severity === 'error') - Number(a.severity === 'error')) : [];
  const payload = query.data;
  const recent = Boolean(payload && !query.isError && now - Date.parse(payload.generatedAt) >= -10_000 && now - Date.parse(payload.generatedAt) < 45_000);
  const scheduler = Boolean(recent && payload?.runtimeFresh && payload.runtime?.jobs.length);
  const observations = Boolean(recent && payload?.observationsFresh);
  const history = Boolean(recent && payload?.historyAvailable);
  const data = payload ? { ...payload, runtimeFresh: scheduler } : undefined;
  const internal = installedWorkflows(data).filter((item) => item.surface === 'system');
  const operations = data?.workflows.flatMap((summary) => {
    const definition = internal.find((item) => item.id === summary.id);
    return definition ? [{ definition, summary, state: workflowState(summary, data) }] : [];
  }) ?? [];
  const failures = operations.filter((item) => item.state === 'failed');
  const operationsLink = failures.length > 3 ? `Inspect all ${failures.length} failures`
    : !recent || payload?.runtime?.error ? 'View background operations' : null;
  const covered = internal.every((definition) => operations.some((item) => item.definition.id === definition.id && item.state !== 'unknown'));
  const noRuns = operations.some((item) => item.state === 'never');
  const paused = operations.some((item) => item.state === 'paused');
  const integrationsConfirmed = integrations.available && integrations.unconfirmed === 0;
  const confirmed = covered && scheduler && observations && history && dataCurrent && integrationsConfirmed && !payload?.runtime?.error;
  const issues = (dataCurrent ? degraded : 0) + failures.length + integrations.attention + systemIssues.length + unread.length;
  const sourcesFailing = `${degraded} ${degraded === 1 ? 'source is' : 'sources are'} not working`;
  const titled = !integrations.attention && !failures.length && !systemIssues.length && !unread.length && !(scheduler && payload?.runtime?.error);
  function statusTitle() {
    if (scheduler && payload?.runtime?.error) return 'Schedule settings need attention';
    if (systemIssues[0]) return systemIssues[0].line;
    if (failures.length === 1 && failures[0]) return `${failures[0].definition.label} failed`;
    if (failures.length) return `${failures.length} background operations failed`;
    // Connections counts its own failures under this heading, so a problem that
    // is not a connection's is named instead.
    if (integrations.attention) return 'Needs attention';
    if (unread[0]) return unread[0].line;
    if (issues) return source?.label ?? sourcesFailing;
    if (!confirmed) return 'Current health is unconfirmed';
    if (noRuns) return 'Some operations have not run yet';
    if (paused) return 'Some background operations are paused';
    if (unverified) return 'Some connections need verification';
    return setup ? 'Some connections need setup' : 'Checks are reporting normally';
  }
  const Icon = issues ? TriangleAlert : !confirmed || unverified || noRuns || paused ? CircleHelp : HeartPulse;
  const tone = issues ? 'text-error' : !confirmed || unverified || noRuns || paused ? 'text-muted-foreground' : setup ? 'text-warn' : 'text-healthy';
  const detail = [...systemIssues.slice(1).map(issue => issue.line), titled ? null : source?.label ??
    (dataCurrent && degraded && !integrations.attention ? sourcesFailing : null)].filter(Boolean).join(' · ');
  const waiting = payload?.runtime?.error === SCHEDULES_WAITING;
  const statusItems = [
    { label: 'Scheduler', icon: Timer, ok: scheduler && !payload?.runtime?.error,
      text: !scheduler ? 'Schedule not confirmed' : waiting ? 'Waiting for saved schedules' : 'Using previous schedules', detail: null },
    { label: 'Running jobs', icon: Radio, ok: observations, text: 'No current data', detail: null },
    { label: 'Run history', icon: Activity, ok: history, text: 'Unavailable', detail: null },
    { label: 'Integrations', icon: Radio, ok: integrationsConfirmed && !integrations.attention && integrations.working > 0, failed: integrations.attention > 0,
      text: integrations.attention ? `${integrations.attention} ${integrations.attention === 1 ? 'connection needs' : 'connections need'} attention`
        : !integrations.available ? 'Monitoring incomplete' : integrations.unconfirmed ? `${integrations.unconfirmed} awaiting a result` : 'No active checks',
      detail: integrations.attention && !integrations.available ? 'Monitoring incomplete' : integrations.affectedAssets.length ? `${productCount(integrations.affectedAssets.length)} affected` : null },
  ];
  return <section className="workspace-feature" aria-label="System status"
    data-tone={issues || setup ? 'attention' : tone === 'text-healthy' ? 'good' : undefined}>
    <div className="flex flex-wrap items-center gap-4 py-3 @2xl:gap-6 @2xl:py-4">
      <div aria-hidden className={cn('relative flex size-14 shrink-0 items-center justify-center @xl:size-20', tone)}>
        <svg className="absolute inset-0 size-full" viewBox="0 0 80 80" fill="none" stroke="currentColor">
          <circle cx="40" cy="40" r="38" opacity=".45" strokeDasharray="1 5" strokeWidth="3" />
          <circle cx="40" cy="40" r="30" opacity=".25" strokeWidth="3" />
          <circle cx="40" cy="40" r="25" fill="currentColor" opacity=".12" />
        </svg>
        <Icon className="size-5 @xl:size-6" />
      </div>
      <div className="flex min-w-0 flex-1 basis-40 flex-col items-start gap-1 wrap-anywhere">
        <h2 className="text-xl leading-tight font-semibold tracking-tight @xl:text-2xl">{statusTitle()}</h2>
        {detail ? <p className="max-w-2xl text-sm text-secondary-foreground">{detail}</p> : null}
        {payload && <time dateTime={payload.generatedAt} title={utcRunReference(payload.generatedAt)} className="text-xs text-muted-foreground tabular-nums">Updated {workflowRunAge(payload.generatedAt, now).toLowerCase()}</time>}
      </div>
      {source && <Link className="inline-flex min-h-11 items-center gap-2 rounded-control border border-border bg-card px-4 text-sm font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        to={source.to}>Check product sources <ArrowUpRight aria-hidden className="size-4 shrink-0" /></Link>}
    </div>
    {/* Only what is not fine: a cell that is fine says nothing; all four fine
        is no grid at all. */}
    {statusItems.some((item) => !item.ok) ? <div className="grid divide-y divide-border border-t border-border md:auto-cols-fr md:grid-flow-col md:divide-x md:divide-y-0" data-status-cells>{statusItems.filter((item) => !item.ok).map((item) => <div key={item.label} className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 py-3 md:block md:space-y-1 md:px-5 md:first:ps-0 md:last:pe-0">
      <div className="flex items-center gap-2 text-xs text-muted-foreground"><item.icon className="size-3.5" aria-hidden />{item.label}</div>
      <p className={cn('text-sm font-medium', item.failed ? 'text-error' : 'text-foreground')}>{item.text}</p>{item.detail ? <p className="text-xs text-muted-foreground">{item.detail}</p> : null}
    </div>)}</div> : null}
    {unread.length > 0 && <div className="space-y-1 border-t border-border py-3" aria-label="Sources not read" role="group">{unread.map(({ key, line, site, to }) => <Link key={key} to={to} className="flex min-h-12 flex-wrap items-center justify-between gap-3 rounded-md px-3 py-2 text-sm outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"><span className="min-w-0 wrap-anywhere"><span className="font-medium">{line}</span><span className="text-muted-foreground"> · {site}</span></span><ArrowUpRight className="size-4" aria-hidden /></Link>)}</div>}
    {failures.length > 0 && <div className="space-y-1 border-t border-border py-3" aria-label="Failed background operations">{failures.slice(0, 3).map((item) => ({ ...item, run: decidingRun(item.summary) })).map(({ definition, summary, run }) => <Link key={definition.id} to={`/health/operations/${definition.id}${run ? `?run=${encodeURIComponent(run.id)}` : ''}`} className="flex min-h-12 flex-wrap items-center justify-between gap-3 rounded-md px-3 py-2 text-sm outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"><span className="min-w-0 wrap-anywhere"><span className="font-medium">{definition.label}</span>{failingSiteNames(summary) && <span className="text-muted-foreground"> · {failingSiteNames(summary)}</span>}</span><span className="flex items-center gap-4"><WorkflowStateLabel state="failed" />{run && <time dateTime={run.startedAt} title={utcRunReference(run.startedAt)} className="text-xs text-muted-foreground">{workflowRunAge(run.startedAt, now)}</time>}<ArrowUpRight className="size-4" aria-hidden /></span></Link>)}</div>}
    {integrations.attention > 0 || operationsLink ? (
      <div className="flex flex-wrap items-center justify-between gap-x-4 border-t border-border py-2 text-xs text-muted-foreground">
        {integrations.attention > 0 && (
          <Link to="/health#integration-health" className="inline-flex min-h-8 items-center gap-1 font-medium text-foreground underline underline-offset-4 max-sm:min-h-11">
            Review connections<ArrowUpRight className="size-3.5" aria-hidden />
          </Link>
        )}
        {operationsLink && (
          <Link to="/health/operations" className="ms-auto inline-flex min-h-8 items-center gap-1 font-medium text-foreground hover:underline max-sm:min-h-11">
            {operationsLink}<ArrowUpRight className="size-3.5" aria-hidden />
          </Link>
        )}
      </div>
    ) : null}
  </section>;
}
