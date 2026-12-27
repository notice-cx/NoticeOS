import type { GoalComparison } from "@shared/watch-windows";
import { EMPTY_PLAN, activeChoices, firstInPlan, planOrder, planView, planWeek, revisePlan, revisitDay, withChoice,
  type PlanChange, type PlanChoice, type PlanDocument, type PlanPlace, type WeeklyPlan } from "@shared/weekly-plan";
import { productNoun } from "@shared/site-noun";
import { GoalResult } from "@/components/GoalResult";
import { useState } from "react";
import { taskPath } from "@/lib/task-path";
import { Link } from "react-router-dom";
import { CalendarDays, ChevronDown, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AgentsNext } from "./useAgentsNext";

interface TaskLink {
  id: string;
  project: string;
  title: string;
}

export interface WeeklyIdea {
  id: string;
  /** The product a choice is saved for; the idea's own id when left out. */
  productId?: string;
  product: string;
  /** The improvement that would come next, or null when none is ready. */
  title: string | null;
  reason: string;
  revisit?: string;
  task?: { id: string; project: string };
  /** Improvements somebody has already begun. */
  started?: TaskLink[];
  /** One fix or chore of this product that keeps its place, when one is listed. */
  keeps?: string;
}

export interface WeeklyResult {
  id: string;
  product: string;
  verdict: "met" | "missed" | "unclear" | "pending";
  detail: string;
  goalComparison?: GoalComparison;
}

interface Props {
  ideas: WeeklyIdea[];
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

type Row = WeeklyIdea & { productId: string };
interface Visit { week: string; version: number; document: PlanDocument }
interface Pending { productId: string; choice: PlanChoice | null; snapshot: string }

const link = "underline underline-offset-4";

function Task({ id, project, title }: TaskLink) {
  return <Link className={link} to={taskPath(id, project)}>{title}</Link>;
}

/** What one choice would change, said before it is saved. */
function Effect({ row, choice, current, rows, choices, revisit, agents, place }: {
  row: Row; choice: PlanChoice | null; current: PlanChoice | undefined; rows: Row[]; choices: { productId: string; choice: PlanChoice }[];
  revisit: string; agents?: AgentsNext; place?: PlanPlace;
}) {
  const before = firstInPlan(rows, choices);
  const after = firstInPlan(rows, withChoice(choices, row.productId, choice));
  const waits = choice === "hold" || choice === "stop";
  const started = row.started ?? [];
  return <div role="status" className="space-y-1.5">
    <p>
      {choice === "focus" && (after === row ? <>“{row.title}” goes first until {revisit}.</>
        : <>“{row.title}” goes ahead of products without a focus until {revisit}{after && <>, after “{after.title}” for {after.product}</>}.</>)}
      {waits && (row.title ? <>“{row.title}” waits until {revisit}. </> : <>{row.product} starts no new improvement until {revisit}. </>)}
      {choice === null && <>{row.product} returns to its suggested place.</>}
      {after !== before && after === row && before && <> “{before.title}” for {before.product} moves later.</>}
      {after !== before && after !== row && (after ? <> “{after.title}” for {after.product} goes first.</> : <> No other improvement is ready.</>)}
    </p>
    {choice === "stop" && <p>Notice also stops checking new ideas for {row.product}. {row.revisit}</p>}
    {waits && started.length > 0 && <p>
      Already started and still running: {started.map((task, index) => <span key={task.id}>{index > 0 && ", "}<Task {...task} /></span>)}.
      {choice === "stop" && " End it in Ntasks if it should not finish."}
    </p>}
    {agents && (agents.checking ? <p>Checking whether agents’ Next in Ntasks can follow this.</p> : agents.reason !== null ? <p>{agents.reason}</p> : <>
      {choice === "focus" && row.task && place?.task !== row.task.id && <p>Adds “{row.title}” to Next in Ntasks, the list agents take work from first, until {revisit}.</p>}
      {place && (choice !== "focus" || place.task !== row.task?.id) && <p>Takes back the place in Next that this plan gave {row.product}.</p>}
      {waits && !place && row.task && <p>Ntasks keeps the task open, so an agent can still pick it up there.</p>}
    </>)}
    <p className="text-muted-foreground">
      Fixes, incidents and maintenance for {row.product} keep running{row.keeps && <>, including “{row.keeps}”</>}.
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
  const newer = !!row.task && row.task.id !== place?.task && state !== "started" && state !== "unread";
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
    <p className="text-muted-foreground">
      {state === "next" && <>“{title}” is in agents’ Next in Ntasks until {revisit}.</>}
      {state === "kept" && <>“{title}” was already in agents’ Next in Ntasks. This plan leaves that as it is.</>}
      {state === "started" && <>Work on “{title}” has started.</>}
      {state === "closed" && <>“{title}” is closed.</>}
      {state === "out" && <>“{title}” is not in agents’ Next in Ntasks.</>}
      {state === "unread" && <>Ntasks has not said whether “{title}” is in agents’ Next.</>}
      {state === null && <>Nothing from {row.product} is in agents’ Next for this plan.</>}
    </p>
    {!readOnly && state === "out" && !newer && <Button size="sm" variant="outline" disabled={agents.busy} onClick={() => agents.put(place!)}>Add to Next</Button>}
    {!readOnly && newer && <Button size="sm" variant="outline" disabled={agents.busy || agents.checking} onClick={replace}>Put “{row.title}” in Next</Button>}
  </div>;
}

export function WeeklyReview({ ideas, results, nowMs, plan: shared, save, agents, titleOf, readOnly, onOpen }: Props) {
  const [visit, setVisit] = useState<Visit | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [all, setAll] = useState(false);
  // A plan saved before Ntasks has answered would leave agents on the old order.
  const waiting = saving || !!agents?.checking;
  const rows: Row[] = ideas.map(idea => ({ ...idea, productId: idea.productId ?? idea.id }));

  const span = shared ?? planWeek(new Date(nowMs), Intl.DateTimeFormat().resolvedOptions().timeZone);
  const own = visit?.week === span.week ? visit : { week: span.week, version: 0, document: EMPTY_PLAN };
  // Every product of a visit is the one on the page, so it needs no other identity.
  const plan = shared ?? planView(own.document, span, own.version, id => id);
  const choices = activeChoices(plan, nowMs);
  const canUndo = plan.canUndo && nowMs < Date.parse(plan.until);
  const planning = rows.some(row => row.title !== null) || choices.length > 0 || canUndo;
  if (!results.length && !planning) return null;

  const placed = (row: Row) => choices.find(item => item.productId === row.productId);
  const focus = firstInPlan(rows, choices);
  const ordered = planOrder(rows, choices);
  const shown = ordered.filter((row, index) => all || index < SHOWN || placed(row));
  const revisit = revisitDay(plan.revisit);
  // Fresh evidence or somebody else's change alters what a choice would displace.
  const snapshot = JSON.stringify([rows.map(({ productId, id, title, started }) => [productId, id, title, started]), results, plan.version, choices]);
  const edit = pending?.snapshot === snapshot ? pending : null;
  const title = focus ? `${focus.product} first` : planning ? "No improvement to start" : "Latest results";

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
  const chosen = (row: Row, choice: PlanChoice | null): PlanChange => choice === null ? { productId: row.productId, choice }
    : { productId: row.productId, choice, ...(choice === "focus" && row.task ? { task: row.task.id } : {}) };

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
          {readOnly && !choices.length ? "Suggested order for new improvements." : <>
            {!readOnly && "Choose what each product does this week. "}
            Every choice ends on {revisit}. Revisit it then. Fixes, incidents and maintenance keep running.
            {!save && !readOnly && " Choices here last for this visit."}
          </>}
        </p>
        {shown.map(row => {
          const choice = placed(row);
          const place = choice?.place;
          const label = choice ? `${LABELS[choice.choice]} until ${revisit}` : row === focus ? "First" : row.title ? "Can wait" : "Nothing to start";
          const choose = (next: PlanChoice | null) => {
            setFailed(null);
            setPending({ productId: row.productId, choice: next, snapshot });
          };
          const change = edit?.productId === row.productId ? edit : null;
          return <section key={row.productId} aria-label={row.product} className="space-y-2 border-t border-border pt-4">
            <div className="font-medium">{row.product} <span className="text-muted-foreground">· {label}</span></div>
            {row.title && <h3 className="text-base font-semibold">{row.task ?
              <Link className="underline-offset-4 hover:underline" to={taskPath(row.task.id, row.task.project)}>{row.title}</Link> : row.title}</h3>}
            <p className="text-muted-foreground">{row.reason}</p>
            {choice?.choice === "focus" && agents && !change && <NextInNtasks row={row} place={place} agents={agents} readOnly={readOnly} revisit={revisit}
              title={place ? titleOf?.(place.task) ?? place.task : ""} replace={() => void commit(chosen(row, "focus"))} />}
            {!readOnly && (change ? <div className="space-y-3 border-l-2 border-primary pl-3">
              <Effect row={row} choice={change.choice} current={choice?.choice} rows={rows} choices={choices} revisit={revisit} agents={agents} place={place} />
              <div className="flex flex-wrap gap-2">
                <Button disabled={waiting} onClick={() => void commit(chosen(row, change.choice))}>{change.choice === null ? "Save" : "Save for this week"}</Button>
                <Button variant="ghost" disabled={saving} onClick={() => { setPending(null); setFailed(null); }}>Cancel</Button>
              </div>
            </div> : <div className="flex flex-wrap gap-2">
              {CHOICES.filter(item => item.choice !== choice?.choice && (item.choice !== "focus" || row.title)).map(item =>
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
