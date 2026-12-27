import { useId, useState, type ReactNode } from "react";
import { assetTypeOf } from "@noticeos/contract/configuration";
import { PLAN_HOLDS } from "@noticeos/contract/portfolio-selection";
import { Link } from "react-router-dom";
import type { AssetDetailFor, AssetDetailResponse } from "@shared/asset-detail-views";
import { goalMeasure, isGoalPlan } from "@shared/goal-plan";
import { recordCorrection, type GoalChange } from "@shared/product-goal";
import type { SourceReading } from "@shared/connection-status";
import { useRecommendationAssessor } from "@/components/AnalysisEvidence";
import { baselineGap } from "@/lib/goal-gap";
import { dayInZone, goalMeasurements, planGoal, withoutBaseline, type PlanDraft } from "@/lib/goal-measures";
import { goalWork } from "@/lib/goal-work";
import { nextProductWork } from "@/lib/next-work";
import { useProductTaskPath } from "@/lib/product-task-links";
import { ProductPlanNote, plannedSuggestion, useProductPlan } from "@/components/ProductPlanNote";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { useBrowserRuntime, useCanEditWorkspace, useOwnerMutation, useOwnerPreferences } from "@/lib/browser-context";
import { MAX_GOAL, productGoalKey, productPlanKey, productStart, readProductGoal, readProductPlan } from "@/lib/product-start";
import { correctionKey, readCorrections, understandProduct } from "@/lib/product-understanding";
import { ownEvidence } from "@/lib/source-matches";
import { useAssetTabPath } from "./AssetTabs";
import { CheckHandoff } from "./CheckHandoff";
import { GoalPlanFields, GoalPlanSummary, GoalWorkList } from "./GoalPlan";
import { SourceMatches, useSourceMatches } from "./SourceMatches";
import { Understanding } from "./Understanding";
import { runningChecks } from "@shared/watch-windows";

interface Props {
  data: AssetDetailFor<"sources"> | AssetDetailFor<"overview">;
  readings: SourceReading[];
  nowMs: number;
  overview?: boolean;
}

export function ProductGoal(props: Props) {
  const writable = useCanEditWorkspace();
  const { asset } = props.data;
  if (!writable || asset.isOs || asset.status === "retired") return null;
  return <GoalEditor key={productGoalKey(asset)} {...props} />;
}

function GoalEditor({ data: page, readings: allReadings, nowMs, overview }: Props) {
  const matches = useSourceMatches(page, allReadings, nowMs);
  const { sources } = matches;
  const data = ownEvidence(page, sources);
  const rejected = new Set<string>(sources.filter(row => row.answer?.match === false).map(row => row.source));
  const readings = allReadings.filter(row => !rejected.has(row.id));
  const preferences = useOwnerPreferences();
  const tabPath = useAssetTabPath();
  const { asset } = data;
  const input = useId();
  const { owner, queries, api } = useBrowserRuntime();
  const hosted = owner.mode === "hosted";
  const [localGoal, setSaved] = useState(() => hosted ? null : readProductGoal(preferences, asset));
  const [localPlan, setLocalPlan] = useState(() => localGoal ? readProductPlan(preferences, asset, localGoal) : undefined);
  const [localHistory, setHistory] = useState(() => localGoal ? readCorrections(preferences.read(correctionKey(asset, localGoal))) : []);
  const [draft, setDraft] = useState<{ value: string; version: number } | null>(null);
  const [choices, setChoices] = useState<PlanDraft>({});
  const [failed, setFailed] = useState(false);
  const [confirmedGoal, setConfirmedGoal] = useState(data.productGoal);
  const remote = data.productGoal && data.productGoal.version > (confirmedGoal?.version ?? 0) ? data.productGoal : confirmedGoal;
  const version = remote?.version ?? 0;
  function edit(value: string | null) {
    setDraft(previous => value === null ? null : { value, version: previous?.version ?? version });
    if (value === null) setChoices({});
  }
  const saved = hosted ? remote?.goal ?? null : localGoal;
  const history = hosted ? remote?.history ?? [] : localHistory;
  const update = useOwnerMutation({
    mutationFn: (change: GoalChange & { expect: number }) => api.saveProductGoal(asset.id, { createdAt: asset.createdAt, ...change }),
    onSuccess: value => {
      setConfirmedGoal(value);
      setFailed(false);
      edit(null);
      const queryKey = ["asset-detail", asset.id];
      queries.setQueriesData<AssetDetailResponse>({ queryKey }, old =>
        old && old.asset.createdAt === asset.createdAt && "productGoal" in old && (old.productGoal?.version ?? 0) < value.version
          ? { ...old, productGoal: value } : old);
      void queries.invalidateQueries({ queryKey });
    },
  }, queries);
  const assess = useRecommendationAssessor();
  const week = useProductPlan(asset.id, nowMs);
  const held = week && week.choice !== "focus" ? PLAN_HOLDS[week.choice] : null;
  const selected = overview && saved && "decisions" in data ? nextProductWork(data, saved, nowMs, assess) : null;
  const suggestion = "decisions" in data ? plannedSuggestion(data, selected, week?.choice) : null;
  const at = Math.max(nowMs, hosted ? remote?.active?.at ?? 0 : 0);
  const savedPlan = hosted ? remote?.plan : localPlan;
  const review = understandProduct(data, readings, at, saved, history, suggestion, savedPlan?.audience);
  const result = review.plan;
  const editing = !overview && (!saved || draft !== null);
  const goal = draft?.value ?? result.goal;
  if (overview && !saved) return null;
  const today = dayInZone(at, data.osTimeZone);
  const measurements = goalMeasurements(data, nowMs);
  const baseline = savedPlan?.baseline ?? null;
  const origin = baseline && goalMeasure(baseline.measure);
  const trusted = savedPlan && (origin && rejected.has(origin.source) ? withoutBaseline(savedPlan) : savedPlan);
  const gap = baselineGap({ goal: goal.trim(), measurements, sources, readings: allReadings, asset: asset.id, editing,
    origin: origin?.source });
  const sourceList = <SourceMatches asset={asset.id} readings={allReadings} matches={matches} />;
  if (!editing) return (
    <section className="min-w-0 space-y-2" aria-labelledby={input}>
      <div className="flex items-center justify-between gap-3">
        <h2 id={input} className="text-sm font-semibold">Your goal</h2>
        {overview ? <Link className="text-sm font-medium underline underline-offset-4" to={tabPath(asset.id, "sources")}>Edit goal</Link>
          : <Button variant="ghost" onClick={() => edit(saved)}>Edit goal</Button>}
      </div>
      <p className="break-words text-lg font-medium">{result.goal}</p>
      {overview && week && <ProductPlanNote plan={week} waiting={selected && !suggestion ? selected.title : undefined} />}
      {(trusted || !overview) && <GoalPlanSummary plan={trusted ?? null} gap={overview ? null : gap} today={today}
        since={baseline && (goalMeasurements(data, nowMs, baseline.to).usable.find(item => item.baseline.measure === baseline.measure)?.baseline ?? null)} />}
      <NextCheck {...result} work={review.work} results={tabPath(asset.id, "activity")}>
        {overview && hosted && <CheckHandoff key={version} data={data} goalVersion={version} review={review}
          held={!!held && !suggestion} />}
      </NextCheck>
      {!overview && <GoalWorkList work={goalWork({
        goal: result.goal,
        plan: trusted ?? { audience: "Everyone", baseline: null, target: null, checkOn: null },
        purpose: result.purpose, website: assetTypeOf(asset) === "website",
        measuring: runningChecks(data.watches.open).length > 0, urgent: !!result.inspectionOnly,
      }).map(item => held && item.kind === "improve" ? { ...item, waits: held } : item)} />}
      {!overview && result.partial && <Link to={tabPath(asset.id, "overview")}
        className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4">
        Continue without more sources
      </Link>}
      <Understanding key={saved} hosted={hosted} version={version} saving={update.isPending}
        review={review} history={history} preview={input => understandProduct(data, readings, at, saved,
          [...history, recordCorrection({ ...input, previous: "" }, at)], suggestion, savedPlan?.audience)} save={(input, expect) => {
        const correction = { ...input, previous: (result.next + " " + result.evidence).slice(0, 500) };
        if (hosted) return update.mutateAsync({ expect, correction }).then(() => true, () => false);
        if (!saved || readProductGoal(preferences, asset) !== saved) return false;
        const key = correctionKey(asset, saved);
        if (JSON.stringify(readCorrections(preferences.read(key))) !== JSON.stringify(history)) return false;
        const updated = [...history, recordCorrection(correction, nowMs)];
        const encoded = JSON.stringify(updated);
        preferences.write(key, encoded);
        if (preferences.read(key) !== encoded) return false;
        setHistory(updated);
        return true;
      }} />
      {!overview && sourceList}
    </section>
  );
  const { plan, hint } = planGoal({ goal: goal.trim(), draft: choices, measurements, today,
    saved: saved ? { goal: saved, plan: trusted } : null, suggested: saved ? "Everyone" : result.audience });
  const preview = understandProduct(data, readings, at, goal.trim() || null, goal.trim() === saved ? history : [], null, plan.audience).plan;
  return (
    <div className="min-w-0 space-y-4">
    <form aria-labelledby={input + "-title"} className="@container min-w-0"
      onSubmit={event => {
        event.preventDefault();
        if (!goal.trim() || goal.length > MAX_GOAL || !isGoalPlan(plan)) return;
        if (hosted) {
          update.mutate({ goal: goal.trim(), plan, expect: draft?.version ?? version }, { onError: () => setFailed(true) });
          return;
        }
        const text = goal.trim();
        preferences.write(productPlanKey(asset), JSON.stringify({ goal: text, plan }));
        preferences.write(productGoalKey(asset), text);
        const confirmed = readProductGoal(preferences, asset);
        const confirmedPlan = readProductPlan(preferences, asset, text);
        const kept = confirmed === text && JSON.stringify(confirmedPlan) === JSON.stringify(plan);
        setFailed(!kept);
        if (kept) {
          setSaved(confirmed);
          setLocalPlan(confirmedPlan);
          setHistory(readCorrections(preferences.read(correctionKey(asset, confirmed))));
          edit(null);
        }
      }}>
      <div className="grid min-w-0 items-start gap-4 @3xl:grid-cols-[1fr_1fr] @3xl:gap-x-7">
      <div>
        <h2 id={input + "-title"} className="text-xl font-semibold tracking-tight">What should improve first?</h2>
        {result.purpose && goal === result.goal && <p className="break-words text-sm text-muted-foreground">Likely customer goal · {result.purpose}</p>}
      </div>
      <div className="max-w-2xl space-y-1.5">
        <label htmlFor={input} className="text-sm font-medium">Product goal *</label>
        <textarea id={input} required rows={3} className={fieldClass + " h-auto w-full resize-y rounded-lg py-2"} maxLength={MAX_GOAL}
          value={goal} disabled={update.isPending} onChange={event => { edit(event.target.value); setFailed(false); }} />
      </div>
      <div className="min-w-0 border-t border-border pt-3 @3xl:border-s @3xl:border-t-0 @3xl:ps-6 @3xl:pt-0 @3xl:col-start-2 @3xl:row-span-3 @3xl:row-start-1">
        <NextCheck {...preview} />
      </div>
      <GoalPlanFields plan={plan} hint={hint} measurements={measurements} gap={gap} disabled={update.isPending}
        onChange={change => { edit(goal); setChoices(previous => ({ ...previous, ...change })); setFailed(false); }} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button type="submit" className="min-h-10 rounded-lg px-4" disabled={update.isPending || !goal.trim() || goal.length > MAX_GOAL}>Save goal</Button>
        {saved && <Button type="button" disabled={update.isPending} variant="ghost" onClick={() => { edit(null); setFailed(false); }}>Cancel</Button>}
        <span className="text-xs text-muted-foreground">{hosted ? "Shared with this workspace." : "Saves in this browser for this sign-in."} Publishing needs separate approval.</span>
      </div>
      </div>
      {failed && <p role="alert" className="mt-3 text-sm text-error">{hosted
        ? "Couldn’t save the goal. Reload to check for changes." : "Couldn’t save the goal. Allow browser storage and try again."}</p>}
    </form>
    {sourceList}
    </div>
  );
}

const headings = { protect: "Immediate risk", check: "What needs checking", prepare: "Finding to explore", wait: "Why this can wait" };

function NextCheck({ next, evidence, access, work, results, children }: ReturnType<typeof productStart> & {
  work?: ReturnType<typeof nextProductWork>;
  /** Where the past results behind the suggestion are listed. */
  results?: string;
  children?: ReactNode;
}) {
  const taskPath = useProductTaskPath();
  const [dropped, ...others] = work?.setAside ?? [];
  return <div className="max-w-3xl space-y-1 break-words border-l-2 border-primary pl-3 text-sm">
    <h3 className="font-semibold">{work ? headings[work.mode] : "First check"}</h3>
    {work && <p>{work.title}</p>}
    <p className="text-muted-foreground">{evidence} {access}</p>
    <p>{next}</p>
    {work && <p className="text-muted-foreground">{work.why} {work.stop}</p>}
    {work?.prediction && <p className="text-muted-foreground">{work.prediction.note}</p>}
    {dropped && <p className="text-muted-foreground">
      Not repeating “{dropped.title}”. {dropped.past.summary} That is too little to try again.
      {others.length > 0 && ` ${others.length} more ${others.length === 1 ? "idea was" : "ideas were"} set aside the same way.`}
    </p>}
    {results && (work?.past || work?.prediction || dropped) && <Link
      className="me-4 inline-flex min-h-11 items-center font-medium underline underline-offset-4" to={results}>
      See past results
    </Link>}
    {work?.task && <Link className="inline-flex min-h-11 items-center font-medium underline underline-offset-4"
      to={taskPath(work.task.taskId)}>
      {work.task.status === "open" ? "Open existing task" : "Review previous task"} {work.task.taskId}
    </Link>}
    {children}
  </div>;
}
