import type { GoalComparison } from "@shared/watch-windows";
import { GoalResult } from "@/components/GoalResult";
import { useState } from "react";
import { taskPath } from "@/lib/task-path";
import { Link } from "react-router-dom";
import { CalendarDays, ChevronDown, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface WeeklyIdea {
  id: string;
  product: string;
  title: string;
  reason: string;
  revisit: string;
  task?: { id: string; project: string };
}

export interface WeeklyResult {
  id: string;
  product: string;
  verdict: "met" | "unproven" | "missed" | "unclear" | "pending";
  detail: string;
  goalComparison?: GoalComparison;
}

type Choice = "first" | "later" | "stop";
interface Placement {
  id: string;
  choice: Choice;
  at: number;
}

interface Props {
  ideas: WeeklyIdea[];
  results: WeeklyResult[];
  nowMs: number;
  readOnly?: boolean;
  preferences?: {
    read(name: string): string | null;
    write(name: string, value: string): void;
  };
}

const KEY = "weekly-review-v1";
export const WEEK_MS = 7 * 86_400_000;
const date = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });

// Only IDs and choices stay on this browser. A priority is temporary.
// A stopped idea stays out of the plan until the owner brings it back.
function readPlan(storage: Props["preferences"]): Placement[] {
  try {
    const input: unknown = JSON.parse(storage?.read(KEY) ?? "[]");
    if (Array.isArray(input)) return input.filter((row): row is Placement =>
      row && typeof row.id === "string" && ["first", "later", "stop"].includes(row.choice) &&
      Number.isSafeInteger(row.at) && row.at >= 0);
  } catch { /* A damaged preference cannot change a task. */ }
  return [];
}

function current(plan: Placement[], now: number) {
  return plan.filter(p => p.at <= now && (p.choice === "stop" || now < p.at + WEEK_MS));
}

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

interface Change {
  id: string;
  choice: Choice | "restore";
  snapshot: string;
}

function first(ideas: WeeklyIdea[], plan: Placement[]) {
  const priority = plan.find(p => p.choice === "first");
  return ideas.find(idea => idea.id === priority?.id) ??
    ideas.find(idea => !plan.some(p => p.id === idea.id));
}

function proposed(plan: Placement[], { id, choice }: Change, nowMs: number) {
  const next = plan.filter(p => p.id !== id && !(choice === "first" && p.choice === "first"));
  if (choice !== "restore") next.push({ id, choice, at: nowMs });
  return next;
}

export function WeeklyReview({ ideas, results, nowMs, preferences, readOnly }: Props) {
  const [saved, setSaved] = useState(() => readOnly ? [] : readPlan(preferences));
  const [undo, setUndo] = useState<Placement[] | null>(null);
  const [pending, setPending] = useState<Change | null>(null);
  const [failed, setFailed] = useState(false);
  if (!ideas.length && !results.length) return null;

  const plan = readOnly ? [] : current(saved, nowMs);
  const placed = (idea: WeeklyIdea) => plan.find(p => p.id === idea.id);
  const focus = first(ideas, plan);
  const ordered = focus ? [focus, ...ideas.filter(idea => idea !== focus)] : ideas;
  // A refresh or an expiry can change which work would be displaced.
  const snapshot = JSON.stringify([ideas, results, plan]);
  const edit = pending?.snapshot === snapshot ? pending : null;
  const preview = edit ? first(ideas, proposed(plan, edit, nowMs)) : null;
  const title = focus ? `${focus.product} first` : ideas.length ? "Ideas on hold" : "Latest results";

  function save(next: Placement[], previous: Placement[] | null) {
    const json = JSON.stringify(next);
    if (preferences) {
      preferences.write(KEY, json);
      if (preferences.read(KEY) !== json) {
        setFailed(true);
        return;
      }
    }
    setSaved(next);
    setUndo(previous);
    setFailed(false);
    setPending(null);
  }

  return <details className="group min-w-0 text-sm text-foreground [overflow-wrap:anywhere]">
    <summary className="-mx-2 flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 rounded-control px-2 py-3 hover:bg-muted">
      <CalendarDays className="size-4 text-muted-foreground" aria-hidden />
      <span className="font-medium">Weekly review</span>
      <span className="min-w-0 text-muted-foreground">{title}</span>
      <ChevronDown className="size-4 group-open:rotate-180" aria-hidden />
    </summary>
    <div className="space-y-4 pb-5">
      <Results results={results} />
      {!!ideas.length && <>
        <p className="text-muted-foreground">
          {readOnly ? "Suggested order." : preferences ? "Draft for this browser and sign-in." : "Draft for this visit."}{" "}
          Agent work and maintenance stay unchanged.
        </p>
        {ordered.map(idea => {
          const entry = placed(idea);
          const held = entry?.choice === "later" || entry?.choice === "stop";
          const label = entry?.choice === "stop" ? "Stopped" : entry?.choice === "later" ? `On hold until ${date(entry.at + WEEK_MS)}`
            : idea === focus ? entry ? `First until ${date(entry.at + WEEK_MS)}` : "First" : "Can wait";
          const choose = (choice: Change["choice"]) => {
            setFailed(false);
            setPending({ id: idea.id, choice, snapshot });
          };
          const change = edit?.id === idea.id ? edit : null;
          return <section key={idea.id} aria-label={idea.product} className="space-y-2 border-t border-border pt-4">
            <div className="font-medium">{idea.product} <span className="text-muted-foreground">· {label}</span></div>
            <h3 className="text-base font-semibold">{idea.task ?
              <Link className="underline-offset-4 hover:underline" to={taskPath(idea.task.id, idea.task.project)}>{idea.title}</Link> : idea.title}</h3>
            <p className="text-muted-foreground">{entry?.choice === "stop" ? idea.revisit : idea.reason}</p>
            {!readOnly && (change ? <div className="space-y-3 border-l-2 border-primary pl-3">
              <p role="status">
                {change.choice === "first" && <>{idea.product} would go first for one week.</>}
                {change.choice === "later" && <>This idea would return on {date(nowMs + WEEK_MS)}.</>}
                {change.choice === "stop" && <>This idea would stay out of the draft until you bring it back. {idea.revisit}</>}
                {change.choice === "restore" && <>This idea would return to its suggested position.</>}
                {preview && preview !== focus && (preview === idea
                  ? focus && <> “{focus.title}” for {focus.product} would move later.</>
                  : <> {preview.product} would go first with “{preview.title}”.</>)}
              </p>
              <p className="text-muted-foreground">Extra spending and releases need separate approval.</p>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => save(proposed(plan, change, nowMs), plan)}>Update draft</Button>
                <Button variant="ghost" onClick={() => { setPending(null); setFailed(false); }}>Cancel</Button>
              </div>
            </div> : <div className="flex flex-wrap gap-2">
              {held ? <Button variant="outline" onClick={() => choose("restore")}>Bring back</Button> : <>
                {idea !== focus && <Button variant="outline" onClick={() => choose("first")}>Put first</Button>}
                <Button variant="outline" onClick={() => choose("later")}>Wait a week</Button>
                <Button variant="ghost" onClick={() => choose("stop")}>Stop idea</Button>
              </>}
            </div>)}
          </section>;
        })}
        {!readOnly && undo && !edit && <div className="flex items-center gap-3" role="status">
          Draft updated
          <Button variant="outline" onClick={() => save(current(undo, nowMs), null)}><RotateCcw aria-hidden />Undo</Button>
        </div>}
        {failed && <p role="alert" className="text-error">Couldn’t save this draft. Check your browser storage and try again.</p>}
      </>}
    </div>
  </details>;
}
