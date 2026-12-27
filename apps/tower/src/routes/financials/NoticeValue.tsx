import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { costSourceLabel } from "@shared/cost-source";
import type { RecurringCost } from "@shared/financials";
import type { NoticeChange, NoticeRun, NoticeValuePayload } from "@shared/notice-value";
import type { AttemptCounts, CheckResult, CostSum, ValueTotals } from "@noticeos/contract/notice-value";
import { ReadFailed } from "@/components/ReadFailed";
import { StateChip, type StateTone } from "@/components/StateChip";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { WATCH_OUTCOME } from "@/components/watch-outcome";
import { useNoticeValue } from "@/hooks/useNoticeValue";
import { formatInt, formatPercent, formatPeriodMonthYear, formatTimestamp } from "@/lib/format";
import { attemptCount, costInState, costText, countOf, hasRecord, resultsText, runCostText, workText } from "@/lib/notice-value-text";
import { analysisWorkflowHref } from "@/routes/workflows/analysis-workflow-links";

const RESULT: Record<CheckResult, { label: string; chip: StateTone; glyph: string }> = {
  improved: WATCH_OUTCOME.ship_confirmed, worse: WATCH_OUTCOME.kill_confirmed, unclear: WATCH_OUTCOME.inconclusive,
  unmeasured: WATCH_OUTCOME.unmeasurable, missed: { label: "Goal not met", chip: "na", glyph: "=" },
};
const UNASSIGNED = "Not assigned to a product";
const RUNS_SHOWN = 50;

/** Mounted by its open panel alone, so the month is read when somebody asks. */
export function NoticeValue({ period, recurringCosts }: { period: string; recurringCosts: readonly RecurringCost[] }) {
  const read = useNoticeValue(period);
  if (read.isError && !read.data) {
    return <ReadFailed title="Couldn’t load what Notice cost" subject="read:notice-value" error={read.error} retrying={read.isFetching} onRetry={() => void read.refetch()} />;
  }
  if (!read.data) return <p role="status" data-status-for="read:notice-value" className="text-sm text-muted-foreground">Loading {formatPeriodMonthYear(period)}…</p>;
  return <Summary data={read.data} recurringCosts={recurringCosts} />;
}

function Summary({ data, recurringCosts }: { data: NoticeValuePayload; recurringCosts: readonly RecurringCost[] }) {
  const { total, unassigned } = data;
  const names = new Map(data.products.map(({ product, displayName }) => [product, displayName]));
  const nameOf = (product: string | null) => product === null ? UNASSIGNED : names.get(product) ?? product;
  const rows = data.products.filter(hasRecord);
  const quiet = data.products.filter((product) => !hasRecord(product));
  return (
    <div className="@container flex min-w-0 flex-col gap-8" data-notice-value={data.period}>
      <div className="flex flex-col gap-3">
        <dl className="m-0 grid grid-cols-2 gap-x-6 gap-y-4 @2xl:grid-cols-4">
          <Figure label="Billed" value={costInState(total.cost, "billed")} />
          <Figure label="Expected, not billed yet" value={costInState(total.cost, "pending")} />
          <Figure label="Not available" value={total.cost.unavailable === 0 ? "None" : countOf(total.cost.unavailable, "charge", "charges")} />
          <Figure label="Confirmed improvements" value={formatInt(total.results.improved)} />
        </dl>
        {total.cost.unavailable > 0 ? (
          <p role="status" data-status-for={`notice-cost:${data.period}`} className="m-0 text-sm">
            Partial total. {countOf(total.cost.unavailable, "charge has", "charges have")} no known amount and {total.cost.unavailable === 1 ? "is" : "are"} not counted as zero.
          </p>
        ) : null}
        <p className="m-0 max-w-prose text-sm text-muted-foreground">
          {data.open ? "The month is still open. " : ""}Counts model usage, search data, operator time and the costs of running Notice. A product’s own hosting and
          domains are left out. Saved time, avoided losses and money earned from an improvement are not measured, so none is shown.
        </p>
      </div>

      <section aria-label="By product" className="min-w-0">
        <SectionLabel title="By product" className="pb-2" />
        <Table stacked>
          <TableHeader>
            <TableRow><TableHead>Product</TableHead><CostHeads /><TableHead>Results</TableHead><TableHead>Work</TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => <TotalsRow key={row.product} name={row.displayName} totals={row} />)}
            {hasRecord(unassigned) ? <TotalsRow name={UNASSIGNED} totals={unassigned} /> : null}
            <TotalsRow name="Total" totals={total} strong />
          </TableBody>
        </Table>
        {quiet.length > 0 ? (
          <p className="mb-0 mt-3 text-sm text-muted-foreground">Nothing recorded for {quiet.map(({ displayName }) => displayName).join(", ")}.</p>
        ) : null}
      </section>

      {total.sources.length > 0 ? (
        <section aria-label="By source" className="min-w-0">
          <SectionLabel title="By source" className="pb-2" />
          <Table stacked>
            <TableHeader><TableRow><TableHead>Source</TableHead><CostHeads /></TableRow></TableHeader>
            <TableBody>
              {total.sources.map(({ source, cost }) => (
                <TableRow key={source}>
                  <TableCell label="Source" className="font-medium wrap-anywhere">{costSourceLabel(source, recurringCosts)}</TableCell>
                  <CostCells cost={cost} />
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </section>
      ) : null}

      <Results data={data} nameOf={nameOf} />
      <Work data={data} nameOf={nameOf} />
    </div>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col-reverse justify-end">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="m-0 text-xl font-semibold tabular-nums wrap-anywhere">{value}</dd>
    </div>
  );
}

const CostHeads = () => <>
  <TableHead className="text-end">Billed</TableHead><TableHead className="text-end">Expected</TableHead><TableHead className="text-end">Not available</TableHead>
</>;

function CostCells({ cost }: { cost: CostSum }) {
  return <>
    <TableCell label="Billed" className="text-end tabular-nums">{costInState(cost, "billed")}</TableCell>
    <TableCell label="Expected" className="text-end tabular-nums">{costInState(cost, "pending")}</TableCell>
    <TableCell label="Not available" className="text-end tabular-nums">{cost.unavailable === 0 ? "None" : countOf(cost.unavailable, "charge", "charges")}</TableCell>
  </>;
}

function TotalsRow({ name, totals, strong = false }: { name: string; totals: ValueTotals; strong?: boolean }) {
  return (
    <TableRow className={strong ? "font-semibold" : undefined}>
      <TableCell label="Product" className={strong ? undefined : "font-medium wrap-anywhere"}>{name}</TableCell>
      <CostCells cost={totals.cost} />
      <TableCell label="Results">{resultsText(totals)}</TableCell>
      <TableCell label="Work">{workText(totals)}</TableCell>
    </TableRow>
  );
}

type NameOf = (product: string | null) => string;

function Results({ data, nameOf }: { data: NoticeValuePayload; nameOf: NameOf }) {
  const { measuring, unchecked } = data.total;
  return (
    <section aria-label="Measured results" className="min-w-0">
      <SectionLabel title="Measured results" caption="Before and after a change. Something else in the same days can explain a difference." className="pb-2" />
      {data.changes.length > 0 ? (
        <ul className="m-0 list-none divide-y divide-border p-0">
          {data.changes.map((change) => <ChangeRow key={`${change.product}:${change.change}`} change={change} name={nameOf(change.product)} />)}
        </ul>
      ) : <p className="m-0 text-sm">No result in {formatPeriodMonthYear(data.period)}.</p>}
      {measuring > 0 ? <Note>{countOf(measuring, "change is", "changes are")} still being measured.</Note> : null}
      {unchecked > 0 ? <Note>{countOf(unchecked, "released change has", "released changes have")} no check, so the effect is unknown.</Note> : null}
    </section>
  );
}

const Note = ({ children }: { children: ReactNode }) => <p className="mb-0 mt-2 text-sm text-muted-foreground">{children}</p>;

function ChangeRow({ change, name }: { change: NoticeChange; name: string }) {
  const { label, chip, glyph } = RESULT[change.result];
  return (
    <li className="flex min-w-0 flex-col gap-1 py-3 text-sm">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <StateChip label={label} tone={chip} glyph={glyph} subject={`change:${change.change}`} />
        <span className="min-w-0 font-medium wrap-anywhere">
          {change.product === null ? name : (
            <Link to={`/assets/${encodeURIComponent(change.product)}/activity`} className="underline-offset-4 hover:underline max-sm:inline-flex max-sm:min-h-11 max-sm:items-center">{name}</Link>
          )} · {change.change}
        </span>
      </div>
      <ul className="m-0 list-none p-0 text-muted-foreground tabular-nums">
        {change.checks.map((check) => (
          <li key={check.id} className="wrap-anywhere">
            {check.measure}{check.scope ? ` ${check.scope}` : ""}: {check.changePct === null ? "no comparison"
              : `${check.changePct > 0 ? "+" : check.changePct < 0 ? "−" : ""}${formatPercent(Math.abs(check.changePct))}%`} · <time dateTime={check.closedAt}>{formatTimestamp(check.closedAt)}</time>
          </li>
        ))}
      </ul>
      {change.countedBefore ? <p className="m-0 text-muted-foreground">The same result was counted in an earlier month, so it is not counted again.</p> : null}
    </li>
  );
}

const RUN_STATE: Record<NoticeRun["state"], string> = { done: "Finished", failed: "Failed", running: "Waiting for a result", unconfirmed: "Not confirmed" };

function Work({ data, nameOf }: { data: NoticeValuePayload; nameOf: NameOf }) {
  const { runs, closedTasks, total } = data;
  return (
    <section aria-label="Work and failed attempts" className="min-w-0">
      <SectionLabel title="Work and failed attempts" caption="Finished work is not a measured result." className="pb-2" />
      {runs.length > 0 ? <>
        <p className="mb-1 mt-0 text-sm">{attemptText(total.runs, "workflow run", "workflow runs")}</p>
        <ul className="m-0 list-none divide-y divide-border p-0">
          {runs.slice(0, RUNS_SHOWN).map((run) => (
            <li key={run.id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2 text-sm" data-notice-run={run.id}>
              <span className="min-w-0 wrap-anywhere">
                <Link to={analysisWorkflowHref(run.workflowId, run.id)} className="font-medium underline-offset-4 hover:underline max-sm:inline-flex max-sm:min-h-11 max-sm:items-center">{run.name}</Link>
                <span className="text-muted-foreground"> · {run.product === null ? "Several products" : nameOf(run.product)} · <time dateTime={run.at}>{formatTimestamp(run.at)}</time></span>
              </span>
              <span className="tabular-nums">
                {RUN_STATE[run.state]}{run.recovered ? " after a failed run" : run.retry ? " on a retry" : ""} · <span className="text-muted-foreground">Cost: {runCostText(run)}</span>
              </span>
            </li>
          ))}
        </ul>
        {runs.length > RUNS_SHOWN ? <Note>The newest {RUNS_SHOWN} of {formatInt(runs.length)} runs.</Note> : null}
      </> : null}
      {attemptCount(total.searches) > 0 ? <p className="mb-0 mt-3 text-sm">{attemptText(total.searches, "search data request", "search data requests")}</p> : null}
      {closedTasks.map((tasks) => (
        <p key={tasks.product} className="mb-0 mt-3 text-sm">
          {nameOf(tasks.product)}: {countOf(tasks.closed, "task", "tasks")} closed{tasks.unreadDays > 0 ? `, not counting ${countOf(tasks.unreadDays, "day", "days")} without a record` : ""}.
        </p>
      ))}
      {runs.length === 0 && closedTasks.length === 0 && attemptCount(total.searches) === 0 ? <p className="m-0 text-sm">No work recorded in {formatPeriodMonthYear(data.period)}.</p> : null}
    </section>
  );
}

/** "12 search data requests: 10 finished, 2 failed ($0.02 billed). 1 worked after a failure." */
function attemptText(counts: AttemptCounts, one: string, many: string): string {
  const states = [
    ...(counts.done > 0 ? [`${formatInt(counts.done)} finished`] : []),
    ...(counts.failed > 0 ? [`${formatInt(counts.failed)} failed (${costText(counts.failedCost)})`] : []),
    ...(counts.running > 0 ? [`${formatInt(counts.running)} waiting for a result`] : []),
    ...(counts.unconfirmed > 0 ? [`${formatInt(counts.unconfirmed)} not confirmed by the provider`] : []),
  ];
  return `${countOf(attemptCount(counts), one, many)}: ${states.join(", ")}.${counts.recovered > 0 ? ` ${formatInt(counts.recovered)} worked after a failure.` : ""}`;
}
