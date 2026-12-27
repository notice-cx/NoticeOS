import { portfolioChoiceScope, selectPortfolioWork, type PortfolioChoiceScope, type PortfolioInput, type PortfolioSelection } from "@noticeos/contract/portfolio-selection";
import type { GoalComparison } from "@shared/watch-windows";
import { EMPTY_PLAN, activeChoices, planView, planWeek, productChoices, revisePlan, revisitDay, withChoice,
  type PlanChange, type PlanChoice, type PlanDocument, type PlanPlace, type WeeklyPlan } from "@shared/weekly-plan";
import { nameList, productNoun } from "@shared/site-noun";
import { GoalResult } from "@/components/GoalResult";
import { useState } from "react";
import { taskPath } from "@/lib/task-path";
import { Link } from "react-router-dom";
import { CalendarDays, ChevronDown, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AgentsNext } from "./useAgentsNext";

/** A product somebody can choose for. */
export interface WeeklyProduct {
  id: string;
  name: string;
}

export interface WeeklyResult {
  id: string;
  product: string;
  verdict: "met" | "unproven" | "missed" | "unclear" | "pending";
  detail: string;
  goalComparison?: GoalComparison;
}

interface Props {
  products: readonly WeeklyProduct[];
  /** What Portfolio compares, so the review shows and previews its choice; null while it is read. */
  compared: PortfolioInput | null;
  /** Whether an improvement is ready, known before the comparison is read. */
  ready?: boolean;
  results: WeeklyResult[];
  nowMs: number;
  readOnly?: boolean;
  /** The plan everyone in the workspace shares. */
  plan?: WeeklyPlan;
  /** Saves a change for everyone. Left out, choices last for this visit. */
  save?: (change: PlanChange) => Promise<void>;
  agents?: AgentsNext;
  /** A task's title, for a place in Next whose task is no longer the next idea. */
  titleOf?: (task: string) => string | undefined;
  onOpen?: (open: boolean) => void;
}

export const WEEK_MS = 7 * 86_400_000;
const SHOWN = 3;

const guidance = {
  met: "Check that the gain lasts.",
  unproven: "Effect not proven. Save a comparison before the next change ships.",
  missed: "Review the change before expanding it.",
  unclear: "Check again before repeating the change.",
  pending: "Wait for the check to finish.",
};

function Results({ results }: Pick<Props, "results">) {
  if (!results.length) return null;
  return <div className="space-y-2 border-t border-border pt-4">
    <h3 className="font-semibold">What we learned</h3>
    {results.map(result => <p key={result.id}>
      <strong className="font-medium">{result.product}</strong> · {result.detail}{" "}
      {result.goalComparison && <span className="my-1.5 block"><GoalResult comparison={result.goalComparison} /></span>}
      <span className="text-muted-foreground">{guidance[result.verdict]}</span>
    </p>)}
  </div>;
}

const LABELS = { focus: "In focus", hold: "On hold", stop: "Stopped" } as const;
const CHOICES: { choice: PlanChoice; label: string }[] = [
  { choice: "focus", label: "Focus" }, { choice: "hold", label: "Hold" }, { choice: "stop", label: "Stop" },
];

interface Row extends WeeklyProduct, PortfolioChoiceScope {
  /** Improvements somebody has already begun. */
  started: PortfolioInput["products"][number]["underway"];
}
interface Visit { week: string; version: number; document: PlanDocument }
interface Pending { productId: string; choice: PlanChoice | null; snapshot: string }

const underlined = "underline underline-offset-4";

/** What one choice would change, said before it is saved. `now` and `then` are
 * Portfolio's own answers without and with it. */
function Effect({ row, choice, current, now, then, revisit, agents, place }: {
  row: Row; choice: PlanChoice | null; current: PlanChoice | undefined; now: PortfolioSelection; then: PortfolioSelection;
  revisit: string; agents?: AgentsNext; place?: PlanPlace;
}) {
  const { improvement, started } = row;
  const waits = choice === "hold" || choice === "stop";
  const job = (next: PortfolioSelection["next"]) => next && JSON.stringify([next.productId, next.title]);
  const moves = job(now.next) !== job(then.next);
  const own = then.next?.productId === row.id && then.next.title === improvement?.title;
  return <div role="status" className="space-y-1.5">
    <p>
      {choice === "focus" && (own ? <>“{improvement!.title}” comes first until {revisit}.</>
        : <>“{improvement?.title}” goes ahead of products without a focus until {revisit}{then.next && <>, after “{then.next.title}” for {then.next.name}</>}.</>)}
      {waits && (improvement ? <>“{improvement.title}” waits until {revisit}.</> : <>{row.name} starts no improvement until {revisit}.</>)}
      {choice === null && <>{row.name} returns to its suggested place.</>}
      {moves && own && now.next && <> “{now.next.title}” for {now.next.name} moves later.</>}
      {moves && !own && (then.next ? choice !== "focus" && <> “{then.next.title}” for {then.next.name} comes first.</> : <> Nothing else is ready to start.</>)}
      {!moves && !own && choice !== "focus" && then.next && <> “{then.next.title}” for {then.next.name} still comes first.</>}
    </p>
    {waits && started.length > 0 && <p>
      Already started and still running: {started.map((task, index) => <span key={task.taskId}>{index > 0 && ", "}
        <Link className={underlined} to={taskPath(task.taskId, row.id)}>{task.title}</Link></span>)}.
      {choice === "stop" && " End it in Ntasks if it should not finish."}
    </p>}
    {agents && (agents.checking ? <p>Checking whether agents’ Next in Ntasks can follow this.</p> : agents.reason !== null ? <p>{agents.reason}</p> : <>
      {choice === "focus" && improvement?.taskId && place?.task !== improvement.taskId &&
        <p>Adds “{improvement.title}” to Next in Ntasks, the list agents take work from first, until {revisit}.</p>}
      {choice === "focus" && improvement && !improvement.taskId && <p>It has no task yet, so agents’ Next in Ntasks stays as it is.</p>}
      {place && (choice !== "focus" || place.task !== improvement?.taskId) && <p>Takes back the place in Next that this plan gave {row.name}.</p>}
      {waits && !place && improvement?.taskId && <p>Ntasks keeps the task open, so an agent can still pick it up there.</p>}
    </>)}
    <p className="text-muted-foreground">
      Customer problems and necessary upkeep for {row.name} are never held back{row.kept && <>, including “{row.kept}”</>}.
      {current !== undefined && choice === null ? "" : ` The choice ends by itself on ${revisit}.`} Extra spending and releases need separate approval.
    </p>
  </div>;
}

/** Where agents stand on a focused product's improvement, as Ntasks says it. */
function NextInNtasks({ row, place, agents, title, revisit, readOnly, replace }: {
  row: Row; place: PlanPlace | undefined; agents: AgentsNext; title: string; revisit: string; readOnly?: boolean; replace: () => void;
}) {
  if (agents.reason !== null) return <p className="text-muted-foreground">{agents.reason}</p>;
  const state = place ? agents.states.get(place.source) ?? "unread" : null;
  const newer = !!row.improvement?.taskId && row.improvement.taskId !== place?.task && state !== "started" && state !== "unread";
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
    <p className="text-muted-foreground">
      {state === "next" && <>“{title}” is in agents’ Next in Ntasks until {revisit}.</>}
      {state === "kept" && <>“{title}” was already in agents’ Next in Ntasks. This plan leaves that as it is.</>}
      {state === "started" && <>Work on “{title}” has started.</>}
      {state === "closed" && <>“{title}” is closed.</>}
      {state === "out" && <>“{title}” is not in agents’ Next in Ntasks.</>}
      {state === "unread" && <>Ntasks has not said whether “{title}” is in agents’ Next.</>}
      {state === null && <>Nothing from {row.name} is in agents’ Next for this plan.</>}
    </p>
    {!readOnly && state === "out" && !newer && <Button size="sm" variant="outline" disabled={agents.busy} onClick={() => agents.put(place!)}>Add to Next</Button>}
    {!readOnly && newer && <Button size="sm" variant="outline" disabled={agents.busy || agents.checking} onClick={replace}>Put “{row.improvement!.title}” in Next</Button>}
  </div>;
}

export function WeeklyReview({ products, compared, ready, results, nowMs, plan: shared, save, agents, titleOf, readOnly, onOpen }: Props) {
  const [visit, setVisit] = useState<Visit | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [all, setAll] = useState(false);
  // A plan saved before Ntasks has answered would leave agents on the old order.
  const waiting = saving || !!agents?.checking;

  const span = shared ?? planWeek(new Date(nowMs), Intl.DateTimeFormat().resolvedOptions().timeZone);
  const own = visit?.week === span.week ? visit : { week: span.week, version: 0, document: EMPTY_PLAN };
  // Every product of a visit is the one on the page, so it needs no other identity.
  const plan = shared ?? planView(own.document, span, own.version, id => id);
  const choices = activeChoices(plan, nowMs);
  const canUndo = plan.canUndo && nowMs < Date.parse(plan.until);
  const planning = !!ready || choices.length > 0 || canUndo;
  if (!results.length && !planning) return null;

  const now = compared && selectPortfolioWork({ ...compared, plan: productChoices(plan, nowMs) });
  const rows = compared && products.map((product): Row => ({ ...product, ...portfolioChoiceScope(compared, product.id),
    started: compared.products.find(({ productId }) => productId === product.id)?.underway.filter(({ kind }) => kind === "improvement") ?? [] }));
  // Portfolio's own order, so the first product here is the one it shows first.
  const order = now ? [...now.next ? [now.next.productId] : [], ...now.waiting.map(({ productId }) => productId)] : [];
  const ordered = [...rows ?? []].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const placed = (row: Row) => choices.find(item => item.productId === row.id);
  const shown = ordered.filter((row, index) => all || index < SHOWN || placed(row));
  const revisit = revisitDay(plan.revisit);
  // Fresh evidence or somebody else's change alters what a choice would displace.
  const snapshot = JSON.stringify([rows, results, plan.version, choices, now?.next?.productId, now?.next?.title]);
  const edit = pending?.snapshot === snapshot ? pending : null;
  const focused = choices.filter(({ choice }) => choice === "focus").map(({ productId }) => products.find(({ id }) => id === productId)?.name ?? productId);
  const title = focused.length ? `${nameList(focused)} in focus` : choices.length ? `Choices until ${revisit}`
    : !planning ? "Latest results" : readOnly ? "No choices this week" : "Choose this week’s focus";

  async function commit(change: PlanChange) {
    setFailed(null);
    if (!save) {
      const next = revisePlan(own.document, change, span.week, own.version + 1, id => id);
      if (next) setVisit({ week: span.week, version: own.version + 1, document: next });
      setPending(null);
      return;
    }
    setSaving(true);
    try { await save(change); setPending(null); }
    catch (error) { setFailed(error instanceof Error ? error.message : "Couldn’t save the plan."); }
    finally { setSaving(false); }
  }
  const chosen = (row: Row, choice: PlanChoice | null): PlanChange => choice === null ? { productId: row.id, choice }
    : { productId: row.id, choice, ...(choice === "focus" && row.improvement?.taskId ? { task: row.improvement.taskId } : {}) };

  return <details className="group min-w-0 text-sm text-foreground [overflow-wrap:anywhere]" onToggle={event => onOpen?.(event.currentTarget.open)}>
    <summary className="-mx-2 flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 rounded-control px-2 py-3 hover:bg-muted">
      <CalendarDays className="size-4 text-muted-foreground" aria-hidden />
      <span className="font-medium">Weekly review</span>
      <span className="min-w-0 text-muted-foreground">{title}</span>
      <ChevronDown className="size-4 group-open:rotate-180" aria-hidden />
    </summary>
    <div className="space-y-4 pb-5">
      <Results results={results} />
      {planning && <>
        <p className="text-muted-foreground">
          {!readOnly && "Choose what each product does this week. "}
          Every choice ends on {revisit}. Revisit it then. Customer problems and necessary upkeep are never held back.
          {!save && !readOnly && " Choices here last for this visit."}
        </p>
        {!now && <p role="status" className="text-muted-foreground">Comparing your products…</p>}
        {now && shown.map(row => {
          const choice = placed(row);
          const place = choice?.place;
          const first = now.next?.productId === row.id;
          const label = choice ? `${LABELS[choice.choice]} until ${revisit}` : first ? "First" : null;
          const at = first ? now.next : now.waiting.find(({ productId }) => productId === row.id);
          const why = at?.title && at.title === row.improvement?.title ? at.why : row.why;
          const choose = (next: PlanChoice | null) => {
            setFailed(null);
            setPending({ productId: row.id, choice: next, snapshot });
          };
          const change = edit?.productId === row.id ? edit : null;
          return <section key={row.id} aria-label={row.name} className="space-y-2 border-t border-border pt-4">
            <div className="font-medium">{row.name} {label && <span className="text-muted-foreground">· {label}</span>}</div>
            {row.improvement && <h3 className="text-base font-semibold">{row.improvement.taskId ?
              <Link className="underline-offset-4 hover:underline" to={taskPath(row.improvement.taskId, row.id)}>{row.improvement.title}</Link> : row.improvement.title}</h3>}
            {row.improvement?.evidence && <p>{row.improvement.evidence}</p>}
            {at?.title && at.title !== row.improvement?.title && <p>“{at.title}” comes first here. {at.why}</p>}
            {(why || !at?.title) && <p className="text-muted-foreground">{why ?? at?.why ?? "No improvement is ready to start."}</p>}
            {choice?.choice === "focus" && agents && !change && <NextInNtasks row={row} place={place} agents={agents} readOnly={readOnly} revisit={revisit}
              title={place ? titleOf?.(place.task) ?? place.task : ""} replace={() => void commit(chosen(row, "focus"))} />}
            {!readOnly && (change ? <div className="space-y-3 border-l-2 border-primary pl-3">
              <Effect row={row} choice={change.choice} current={choice?.choice} now={now} revisit={revisit} agents={agents} place={place}
                then={selectPortfolioWork({ ...compared!, plan: withChoice(plan, nowMs, row.id, change.choice) })} />
              <div className="flex flex-wrap gap-2">
                <Button disabled={waiting} onClick={() => void commit(chosen(row, change.choice))}>{change.choice === null ? "Save" : "Save for this week"}</Button>
                <Button variant="ghost" disabled={saving} onClick={() => { setPending(null); setFailed(null); }}>Cancel</Button>
              </div>
            </div> : <div className="flex flex-wrap gap-2">
              {CHOICES.filter(item => item.choice !== choice?.choice && (item.choice !== "focus" || row.improvement)).map(item =>
                <Button key={item.choice} variant="outline" onClick={() => choose(item.choice)}>{item.label}</Button>)}
              {choice && <Button variant="ghost" onClick={() => choose(null)}>Clear choice</Button>}
            </div>)}
          </section>;
        })}
        {shown.length < ordered.length && <Button variant="ghost" onClick={() => setAll(true)}>
          Show {ordered.length - shown.length} more {productNoun(ordered.length - shown.length)}</Button>}
        {!readOnly && agents?.leftover.map(place => <div key={place.source} className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
          <p>“{titleOf?.(place.task) ?? place.task}” is still in agents’ Next from an earlier choice.</p>
          <Button size="sm" variant="outline" disabled={agents.busy} onClick={() => agents.take(place)}>Take out of Next</Button>
        </div>)}
      </>}
      {!readOnly && canUndo && !edit && <div className="flex flex-wrap items-center gap-3">
        <span className="text-muted-foreground">{save ? "The plan was changed." : "Plan updated."}</span>
        <Button variant="outline" disabled={waiting} onClick={() => void commit({ undo: true })}><RotateCcw aria-hidden />Undo last change</Button>
      </div>}
      {failed && <p role="alert" className="text-error">{failed}</p>}
      {agents?.failed && <p role="alert" className="text-error">The plan is saved. Ntasks did not change Next for {agents.failed}</p>}
    </div>
  </details>;
}
