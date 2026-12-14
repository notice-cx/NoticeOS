import { Activity, ArrowUpRight, CircleHelp, HeartPulse, Radio, Timer, TriangleAlert } from 'lucide-react';
import { Link } from 'react-router-dom';
import { backgroundWorkSummary, installedWorkflows, workflowState, workflowRunAge } from '@shared/workflows';
import { utcRunReference } from '@shared/scheduled-jobs';
import type { IntegrationStatus } from '@shared/integration-status';
import { productCount } from '@shared/site-noun';
import { WorkflowStateLabel } from '@/components/WorkflowVisuals';
import { useWorkflows } from '@/hooks/useWorkflows';
import { useNow } from '@/hooks/useNow';
import { useWall } from '@/hooks/useWall';
import { withSystemIssues } from '@/lib/wall-system-state';
import { cn } from '@/lib/utils';

export function ServiceOverview({ dataCurrent, degraded, unverified, setup, integrations }: { dataCurrent: boolean; degraded: number; unverified: number; setup: number; integrations: IntegrationStatus }) {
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
  const covered = internal.every((definition) => operations.some((item) => item.definition.id === definition.id && item.state !== 'unknown'));
  const noRuns = operations.some((item) => item.state === 'never');
  const paused = operations.some((item) => item.state === 'paused');
  const integrationsConfirmed = integrations.available && integrations.unconfirmed === 0;
  const confirmed = covered && scheduler && observations && history && dataCurrent && integrationsConfirmed && !payload?.runtime?.error;
  const issues = (dataCurrent ? degraded : 0) + failures.length + integrations.attention + systemIssues.length;
  function statusTitle() {
    if (scheduler && payload?.runtime?.error) return 'Schedule settings need attention';
    if (systemIssues[0]) return systemIssues[0].line;
    if (failures.length === 1 && failures[0]) return `${failures[0].definition.label} failed`;
    if (failures.length) return `${failures.length} background operations failed`;
    if (issues) return 'Needs attention';
    if (!confirmed) return 'Current health is unconfirmed';
    if (noRuns) return 'Some operations have not run yet';
    if (paused) return 'Some background operations are paused';
    if (unverified) return 'Some connections need verification';
    return setup ? 'Some connections need setup' : 'Checks are reporting normally';
  }
  const Icon = issues ? TriangleAlert : !confirmed || unverified || noRuns || paused ? CircleHelp : HeartPulse;
  const tone = issues ? 'text-error' : !confirmed || unverified || noRuns || paused ? 'text-muted-foreground' : setup ? 'text-warn' : 'text-healthy';
  const detail = [...systemIssues.slice(1).map(issue => issue.line), dataCurrent && degraded && !integrations.attention ? `${degraded} ${degraded === 1 ? 'source is' : 'sources are'} not working` : null].filter(Boolean).join(' · ');
  const statusItems = [
    { label: 'Scheduler', icon: Timer, ok: scheduler && !payload?.runtime?.error, text: !scheduler ? 'Unconfirmed' : payload?.runtime?.error ? 'Settings refresh delayed' : 'Reporting', detail: scheduler && payload?.runtime?.error ? 'Previously confirmed schedules remain active' : null },
    { label: 'Live execution tracking', icon: Radio, ok: observations, text: observations ? 'Reporting' : 'Unconfirmed', detail: null },
    { label: 'Execution history', icon: Activity, ok: history, text: history ? 'Available' : 'Unavailable', detail: null },
    { label: 'Integrations', icon: Radio, ok: integrationsConfirmed && !integrations.attention && integrations.working > 0, failed: integrations.attention > 0, text: integrations.attention ? `${integrations.attention} ${integrations.attention === 1 ? 'connection needs' : 'connections need'} attention` : !integrationsConfirmed ? 'Unconfirmed' : integrations.working ? 'Reporting' : 'No active operations', detail: !integrations.available ? 'Monitoring coverage is incomplete' : integrations.affectedAssets.length ? `${productCount(integrations.affectedAssets.length)} affected` : integrations.unconfirmed ? `${integrations.unconfirmed} awaiting a result` : null },
  ];
  return <section className="overflow-hidden rounded-xl border border-border bg-card" aria-label="System status">
    <div className={cn("flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 p-4 md:px-5 md:py-5", issues ? "bg-error/5" : "bg-muted/20")}>
      <div className="flex min-w-0 items-center gap-3"><span className={cn('flex size-11 shrink-0 items-center justify-center rounded-control bg-card ring-1 ring-inset ring-current/15', tone)}><Icon className="size-5" aria-hidden /></span><div className="min-w-0 wrap-anywhere">
        <h2 className="text-lg leading-tight font-semibold tracking-tight md:text-xl">{statusTitle()}</h2>
        {detail ? <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{detail}</p> : null}
      </div></div>
      {payload && <time dateTime={payload.generatedAt} title={utcRunReference(payload.generatedAt)} className="text-xs text-muted-foreground tabular-nums max-sm:ms-14">Updated {workflowRunAge(payload.generatedAt, now).toLowerCase()}</time>}
    </div>
    {/* Only what is not fine: a cell that is fine says nothing; all four fine
        is no grid at all. */}
    {statusItems.some((item) => !item.ok) ? <div className="grid divide-y divide-border border-t border-border md:auto-cols-fr md:grid-flow-col md:divide-x md:divide-y-0" data-status-cells>{statusItems.filter((item) => !item.ok).map((item) => <div key={item.label} className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-4 py-3 md:block md:space-y-1 md:px-5">
      <div className="flex items-center gap-2 text-xs text-muted-foreground"><item.icon className="size-3.5" aria-hidden />{item.label}</div>
      <p className={cn('text-sm font-medium', item.failed ? 'text-error' : item.ok ? 'text-healthy' : 'text-muted-foreground')}>{item.text}</p>{item.detail ? <p className="text-xs text-muted-foreground">{item.detail}</p> : null}
    </div>)}</div> : null}
    {failures.length > 0 && <div className="space-y-1 border-t border-border p-3" aria-label="Failed background operations">{failures.slice(0, 3).map(({ definition, summary }) => <Link key={definition.id} to={`/health/operations/${definition.id}${summary.latest ? `?run=${encodeURIComponent(summary.latest.id)}` : ''}`} className="flex min-h-12 flex-wrap items-center justify-between gap-3 rounded-md px-3 py-2 text-sm outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"><span className="font-medium">{definition.label}</span><span className="flex items-center gap-4"><WorkflowStateLabel state="failed" />{summary.latest && <time dateTime={summary.latest.startedAt} title={utcRunReference(summary.latest.startedAt)} className="text-xs text-muted-foreground">{workflowRunAge(summary.latest.startedAt, now)}</time>}<ArrowUpRight className="size-4" aria-hidden /></span></Link>)}</div>}
    <div className="flex flex-wrap items-center justify-between gap-x-4 border-t border-border px-4 py-2 text-xs text-muted-foreground md:px-5">
      {integrations.attention ? (
        <Link to="/health#integration-health" className="inline-flex min-h-8 items-center gap-1 font-medium text-foreground underline underline-offset-4 max-sm:min-h-11">
          Review connections<ArrowUpRight className="size-3.5" aria-hidden />
        </Link>
      ) : <p>{backgroundWorkSummary(installedWorkflows(data))}</p>}
      <Link to="/health/operations" className="inline-flex min-h-8 items-center gap-1 font-medium text-foreground hover:underline max-sm:min-h-11">{failures.length > 3 ? `Inspect all ${failures.length} failures` : 'View background operations'}<ArrowUpRight className="size-3.5" aria-hidden /></Link></div>
  </section>;
}
