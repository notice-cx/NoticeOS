import { useId, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { earliestCheck, goalMeasure, periodDays, type GoalBaseline, type GoalPlan } from "@shared/goal-plan";
import { audiences } from "@shared/product-goal";
import { fieldClass } from "@/components/ui/field";
import type { BaselineGap } from "@/lib/goal-gap";
import type { Measurements, PlanDraft } from "@/lib/goal-measures";
import { audiencePeople, type GoalWork } from "@/lib/goal-work";
import { formatCalendarDate, formatCalendarRange, formatInt } from "@/lib/format";

const figure = (value: number) => value < 10 && !Number.isInteger(value) ? value.toFixed(1) : formatInt(value);
const rate = (measure: string) => goalMeasure(measure)?.per === "day" ? "a day" : "a week";

function reported({ from, to, days }: GoalBaseline) {
  const length = periodDays(from, to);
  return days === length ? `all ${length} days reported` : `${days} of ${length} days reported`;
}

function Baseline({ baseline }: { baseline: GoalBaseline }) {
  const known = goalMeasure(baseline.measure);
  return <>
    <span className="tabular-nums">{figure(baseline.value)} {known?.noun} {rate(baseline.measure)}</span>
    <span className="block text-xs text-muted-foreground">
      {known?.sourceLabel} · {formatCalendarRange(baseline.from, baseline.to)} · {reported(baseline)}
    </span>
  </>;
}

function Gap({ gap }: { gap: BaselineGap }) {
  return <>
    <span className="block text-muted-foreground">{gap.text}</span>
    {gap.link && <Link to={gap.link.to} className="inline-flex min-h-11 items-center font-medium underline underline-offset-4 sm:min-h-0">{gap.link.label}</Link>}
  </>;
}

function wider(plan: GoalPlan) {
  return plan.baseline && plan.audience !== "Everyone"
    ? `This count includes everyone, not only ${audiencePeople[plan.audience]}.` : null;
}

export function GoalPlanFields({ plan, hint, measurements, gap, disabled, onChange }: {
  plan: GoalPlan;
  hint: "best" | "step" | null;
  measurements: Measurements;
  gap: BaselineGap;
  disabled: boolean;
  onChange: (change: PlanDraft) => void;
}) {
  const id = useId();
  const { baseline } = plan;
  const measures = measurements.usable.map(item => item.baseline.measure);
  if (baseline && !measures.includes(baseline.measure)) measures.unshift(baseline.measure);
  const field = fieldClass + " block h-10 w-full";
  return <div className="grid max-w-2xl min-w-0 gap-x-4 gap-y-3 text-sm sm:grid-cols-2">
    <div className="space-y-1.5">
      <label htmlFor={id + "-who"} className="font-medium">Who is it for?</label>
      <select id={id + "-who"} className={field} disabled={disabled} value={plan.audience}
        onChange={event => onChange({ audience: audiences.find(name => name === event.target.value) })}>
        {audiences.map(name => <option key={name}>{name}</option>)}
      </select>
    </div>
    {measures.length > 0 && <div className="space-y-1.5">
      <label htmlFor={id + "-measure"} className="font-medium">What shows progress?</label>
      <select id={id + "-measure"} className={field} disabled={disabled} value={baseline?.measure ?? ""}
        onChange={event => onChange({ measure: event.target.value, target: undefined, checkOn: undefined })}>
        <option value="">No measurement</option>
        {measures.map(measure => {
          const known = goalMeasure(measure)!;
          return <option key={measure} value={measure}>{known.label} · {known.sourceLabel}</option>;
        })}
      </select>
    </div>}
    <div className="space-y-1 sm:col-span-2" role="group" aria-label="Baseline">
      <p className="font-medium">{baseline ? "Baseline" : "No baseline yet"}</p>
      <p>{baseline ? <Baseline baseline={baseline} /> : <Gap gap={gap} />}</p>
      {wider(plan) && <p className="text-xs text-muted-foreground">{wider(plan)}</p>}
    </div>
    {baseline && <>
      <div className="space-y-1.5">
        <label htmlFor={id + "-target"} className="font-medium">Target {rate(baseline.measure)}</label>
        <input id={id + "-target"} type="number" min={0} max={1e12} step="any" className={field + " tabular-nums"} disabled={disabled}
          value={plan.target ?? ""} aria-describedby={hint ? id + "-hint" : undefined}
          onChange={event => onChange({ target: event.target.value })} />
        {hint && <p id={id + "-hint"} className="text-xs text-muted-foreground">
          {hint === "best" ? "Suggested from the best week in that period." : "Suggested as about 10% above the baseline."}
        </p>}
      </div>
      <div className="space-y-1.5">
        <label htmlFor={id + "-check"} className="font-medium">Check on</label>
        <input id={id + "-check"} type="date" className={field} disabled={disabled} min={earliestCheck(baseline)}
          value={plan.checkOn ?? ""} onChange={event => onChange({ checkOn: event.target.value })} />
      </div>
    </>}
  </div>;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="break-words">{children}</dd>
  </div>;
}

/** The saved plan. Its baseline is the one it was saved with; a reading taken
 * since then is shown once the check is due, with no claim about its cause. */
export function GoalPlanSummary({ plan, gap, since, today, disowned }: {
  plan: GoalPlan | null;
  gap: BaselineGap | null;
  /** The same measure over a period that began after the baseline. */
  since: GoalBaseline | null;
  today: string;
  /** The baseline's source, when someone has said it is not this product's. */
  disowned: string | null;
}) {
  const baseline = plan?.baseline ?? null;
  const due = !!plan?.checkOn && plan.checkOn <= today;
  return <dl className="grid max-w-3xl gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
    {plan && <Row label="For">{plan.audience}</Row>}
    {baseline ? <>
      <Row label="Baseline">{disowned
        ? `${disowned} was marked as not this product. Edit the goal to choose another measurement.`
        : <><Baseline baseline={baseline} />{wider(plan!) && <span className="block text-xs text-muted-foreground">{wider(plan!)}</span>}</>}</Row>
      {!disowned && <>
        <Row label="Target">{plan!.target === null ? "Not set"
          : <span className="tabular-nums">{figure(plan!.target)} {rate(baseline.measure)}</span>}</Row>
        <Row label={due ? "Check due" : "Check on"}>{plan!.checkOn ? formatCalendarDate(plan!.checkOn) : "Not set"}</Row>
        {due && <Row label="Since then">{since ? <>
          <Baseline baseline={since} />
          <span className="block text-xs text-muted-foreground">This compares two periods. It doesn’t show what caused a difference.</span>
        </> : "No complete period since the baseline."}</Row>}
      </>}
    </> : gap && <Row label="No baseline yet"><Gap gap={gap} /></Row>}
  </dl>;
}

const KIND = { maintain: "Keep it working", improve: "Improve it" };

export function GoalWorkList({ work }: { work: GoalWork[] }) {
  return <div className="max-w-3xl space-y-2 text-sm">
    <h3 className="font-semibold">Proposed work</h3>
    <ul className="space-y-2">
      {work.map(item => <li key={item.kind} className="break-words" data-goal-work={item.kind}>
        <span className="font-medium">{KIND[item.kind]}</span>
        <span className="ml-2 text-xs text-muted-foreground">{item.waits ?? "Can start now"}</span>
        <p className="text-muted-foreground">{item.text}</p>
      </li>)}
    </ul>
    <p className="text-xs text-muted-foreground">Nothing is started for you. Publishing needs separate approval.</p>
  </div>;
}
