import { Rocket } from "lucide-react";
import type { ReactNode } from "react";

import type { HandoffTask, WatchMeasured, WatchWindowItem } from "@shared/asset-detail";
import { isRetired } from "@shared/asset-setup";
import { measurementHold, openCheckTiming, watchDayOf, watchScopeText, watchSeriesLabel, type WatchDraft } from "@shared/watch-windows";
import { WATCH_PLAN_TEXT_MAX, type WatchScopeInput } from "@noticeos/contract/create-watch-window";
import { effectWords, type MeasuredEffect, type WatchComparison, type WatchSpan } from "@noticeos/contract/release-plan";
import { StateChip, type StateTone } from "@/components/StateChip";
import { ListPanel, ListRow } from "@/components/surface/ListPanel";
import { Button } from "@/components/ui/button";
import { useWall } from "@/hooks/useWall";
import { formatCalendarDate, formatCalendarRange } from "@/lib/format";

// --- a change predicted before it ships --------------------------------------
// What the composer asks for, the row while it waits for its deploy, and the
// result beside the prediction once the last check was read.

export type PlanDraft = NonNullable<WatchDraft["plan"]>;
export const EMPTY_PLAN: PlanDraft = { expectedPct: Number.NaN, audience: "", safety: "", comparison: "" };

const field = "h-8 rounded-md border border-border bg-card px-2 text-sm text-foreground";
const label = "flex flex-col gap-1 text-xs text-muted-foreground";

const signed = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1, signDisplay: "exceptZero" });
const pct = (value: number) => `${signed.format(value)}%`;

/** The composer's extra fields for a change that has not shipped. */
export function PlanFields({ assetId, plan, scope, tasks, taskId, onPlan, onTask }: {
  assetId: string;
  plan: PlanDraft;
  scope: WatchScopeInput | null;
  /** The product's filed tasks, one of which the change may belong to. */
  tasks: readonly HandoffTask[];
  taskId: string | null;
  onPlan: (plan: PlanDraft) => void;
  onTask: (taskId: string | null) => void;
}) {
  const products = (useWall().data?.assets ?? []).filter((asset) => asset.id !== assetId && !isRetired(asset.status));
  const set = (change: Partial<PlanDraft>) => onPlan({ ...plan, ...change });
  return (
    <div className="contents" data-plan-fields>
      <label className={label}>
        Predicted improvement %
        <input type="number" min={0} step="any" className={`${field} w-24 tabular-nums`}
          value={Number.isNaN(plan.expectedPct) ? "" : plan.expectedPct}
          onChange={(event) => set({ expectedPct: event.target.valueAsNumber })} />
      </label>
      <label className={`${label} min-w-0`}>
        Compare with
        {scope === null ? (
          <select className={`${field} max-w-[18rem] pe-9`} value={plan.comparison} onChange={(event) => set({ comparison: event.target.value })}>
            <option value="">Nothing (before and after only)</option>
            {products.map((asset) => <option key={asset.id} value={asset.id}>{asset.displayName}</option>)}
          </select>
        ) : (
          <input type="text" className={field} maxLength={2048}
            placeholder={"page" in scope ? "/a-page-you-leave-alone" : "a query you leave alone"}
            value={plan.comparison} onChange={(event) => set({ comparison: event.target.value })} />
        )}
      </label>
      {tasks.length > 0 ? (
        <label className={`${label} min-w-0`}>
          Which task
          <select className={`${field} max-w-[16rem] pe-9`} value={taskId ?? ""} onChange={(event) => onTask(event.target.value || null)}>
            <option value="">Not from a task</option>
            {tasks.map((task) => <option key={task.taskId} value={task.taskId}>{task.taskId} — {task.key}</option>)}
          </select>
        </label>
      ) : null}
      <label className={`${label} min-w-[12rem] flex-1`}>
        Who gets it
        <input type="text" className={field} maxLength={WATCH_PLAN_TEXT_MAX} placeholder="Every visitor"
          value={plan.audience} onChange={(event) => set({ audience: event.target.value })} />
      </label>
      <label className={`${label} min-w-[12rem] flex-1`}>
        What must keep working
        <input type="text" className={field} maxLength={WATCH_PLAN_TEXT_MAX} placeholder="Signing up"
          value={plan.safety} onChange={(event) => set({ safety: event.target.value })} />
      </label>
    </div>
  );
}

/** Another check is still measuring what this change would touch. */
export function HoldNotice({ open, scope, nowMs }: { open: readonly WatchWindowItem[]; scope: WatchScopeInput | null; nowMs: number }) {
  const running = measurementHold(open, scope);
  if (!running) return null;
  const series = watchSeriesLabel(running.metricIntegration, running.metric);
  const until = running.finalCheckDate ? formatCalendarDate(running.finalCheckDate) : null;
  const late = openCheckTiming(running, nowMs).state === "overdue";
  return (
    <span className="block text-xs text-warn" data-plan-hold={running.id}>
      {late
        ? `Hold this change until the overdue ${series} check is read.`
        : `Hold this change: ${series} is still being measured${until ? ` until ${until}` : ""}. Shipping sooner leaves both effects unproven.`}
    </span>
  );
}

function useComparisonName(): (comparison: WatchComparison) => string {
  const assets = useWall().data?.assets;
  return (comparison) => ("asset" in comparison
    ? assets?.find((asset) => asset.id === comparison.asset)?.displayName ?? comparison.asset
    : watchScopeText(comparison));
}

function Facts({ rows }: { rows: readonly (readonly [string, ReactNode] | null)[] }) {
  return (
    <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
      {rows.map((row) => row && (
        <div key={row[0]} className="contents">
          <dt className="text-muted-foreground">{row[0]}</dt>
          <dd className="m-0 wrap-anywhere tabular-nums text-foreground">{row[1]}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The changes with a saved prediction and no deploy yet. They are not checks
 * that are running, and none of them can be late. */
export function PlannedChanges({ open, nowMs, onShipped }: {
  open: readonly WatchWindowItem[];
  nowMs: number;
  /** Records the deploy; absent for a reader who may not. */
  onShipped: ((watch: WatchWindowItem) => void) | null;
}) {
  const nameOf = useComparisonName();
  const waiting = open.flatMap((watch) => (watch.waiting && watch.plan ? [{ watch, plan: watch.plan }] : []));
  if (waiting.length === 0) return null;
  return (
    <ListPanel title="Planned changes" limit={5}>
      {waiting.map(({ watch, plan }) => (
        <ListRow
          key={watch.id}
          glyph={<Rocket className="size-2.5" />}
          marks={{ "data-planned-change": watch.id }}
          title={watch.ref}
          caption={<>
            {watchSeriesLabel(watch.metricIntegration, watch.metric)}{watch.scope ? ` · ${watchScopeText(watch.scope)}` : ""}
            <HoldNotice open={open} scope={watch.scope} nowMs={nowMs} />
          </>}
          value={predictedText(plan.expected_pct)}
          valueLabel="Not shipped yet"
          rowActions={onShipped ? (
            <Button type="button" variant="outline" size="sm" aria-label={`Record the deploy of ${watch.ref}`} onClick={() => onShipped(watch)}>
              Record the deploy
            </Button>
          ) : undefined}
        >
          <Facts rows={[
            ["Compared with", plan.comparison ? nameOf(plan.comparison) : "Nothing. Before and after cannot prove the effect."],
            ["Saved", formatCalendarDate(watchDayOf(watch.registeredAt))],
            ["Checks", `${watch.checks}, counted from the day it ships`],
            plan.audience ? ["Who gets it", plan.audience] : null,
            plan.safety ? ["Must keep working", plan.safety] : null,
            watch.note ? ["Note", watch.note] : null,
          ]} />
        </ListRow>
      ))}
    </ListPanel>
  );
}

const EFFECT_TONE: Record<MeasuredEffect["verdict"], StateTone> = {
  benefit: "affirmative",
  small: "na",
  harm: "caution",
  unclear: "na",
  "not-proven": "na",
  "not-measured": "na",
};

export function EffectChip({ effect, id }: { effect: MeasuredEffect; id: string }) {
  return <StateChip label={effectWords(effect).label} tone={EFFECT_TONE[effect.verdict]} subject={`watch:${id}`} />;
}

/** The effect as one figure; a missing measurement is words, never a zero. */
export function effectFigure({ pct: value }: MeasuredEffect): string {
  return value === null ? "Not measured" : pct(value);
}

export function predictedText(expectedPct: number): string {
  return `Predicted ${pct(expectedPct)}`;
}

/** The prediction, what was measured, how, and what to do next. */
export function PlannedResult({ watch, effect }: { watch: WatchWindowItem; effect: MeasuredEffect }) {
  const nameOf = useComparisonName();
  const { plan, measured } = watch;
  if (!plan) return null;
  const words = effectWords(effect);
  const compared = plan.comparison ? nameOf(plan.comparison) : null;
  return (
    <div className="flex flex-col gap-3" data-planned-result={effect.verdict}>
      <Facts rows={[
        ["Predicted", pct(plan.expected_pct)],
        ["Measured", effectFigure(effect)],
        effect.low !== null && effect.high !== null ? ["Likely range", `${pct(effect.low)} to ${pct(effect.high)} (95%)`] : null,
        ["How", words.how],
        ["Next", words.next],
        ["Saved", formatCalendarDate(watchDayOf(watch.registeredAt))],
        watch.releasedAt ? ["Shipped", formatCalendarDate(watchDayOf(watch.releasedAt))] : null,
        watch.closedAt ? ["Checked", formatCalendarDate(watchDayOf(watch.closedAt))] : null,
        plan.audience ? ["Who got it", plan.audience] : null,
        plan.safety ? ["Must keep working", `${plan.safety}. This check does not test it.`] : null,
        measured && measured.others > 0 ? ["Also recorded", `${measured.others} other ${measured.others === 1 ? "change" : "changes"} on this product in the same days`] : null,
      ]} />
      {measured ? <Totals watch={watch} measured={measured} compared={compared} /> : null}
    </div>
  );
}

function Totals({ watch, measured, compared }: { watch: WatchWindowItem; measured: WatchMeasured; compared: string | null }) {
  const { baseline, post, comparison } = measured;
  const summed = baseline.total !== null || post.total !== null;
  const own = watch.scope ? watchScopeText(watch.scope) : "This product";
  const rows = [{ name: own, baseline, post }, ...(comparison && compared ? [{ name: compared, ...comparison }] : [])];
  return (
    <table className="w-full max-w-xl text-start tabular-nums" aria-label={`${watchSeriesLabel(watch.metricIntegration, watch.metric)} before and after`}>
      <thead>
        <tr className="text-muted-foreground">
          <th scope="col" className="pe-3 text-start font-normal">{summed ? "Total" : "Average"}</th>
          <th scope="col" className="pe-3 text-end font-normal">{formatCalendarRange(baseline.start, baseline.end)}</th>
          <th scope="col" className="text-end font-normal">{formatCalendarRange(post.start, post.end)}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.name} className="text-foreground">
            <th scope="row" className="pe-3 text-start font-normal wrap-anywhere">{row.name}</th>
            <td className="pe-3 text-end"><Figure span={row.baseline} /></td>
            <td className="text-end"><Figure span={row.post} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

/** One period's figure, with the days behind it when some are missing. */
function Figure({ span }: { span: WatchSpan }) {
  if (span.days === 0) return <>Not measured</>;
  const value = number.format(span.total ?? span.per_day);
  return span.days < span.span_days
    ? <>{value} <span className="text-muted-foreground">({span.days} of {span.span_days} days)</span></>
    : <>{value}</>;
}
