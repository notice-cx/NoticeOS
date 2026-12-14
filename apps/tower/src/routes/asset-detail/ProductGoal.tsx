import { useId, useState } from "react";
import { Link } from "react-router-dom";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import type { SourceReading } from "@shared/connection-status";
import { useRecommendationAssessor } from "@/components/AnalysisEvidence";
import { nextProductWork } from "@/lib/next-work";
import { taskPath } from "@/lib/task-path";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { useCanEditWorkspace, useOwnerPreferences } from "@/lib/browser-context";
import { MAX_GOAL, productGoalKey, productStart, readProductGoal } from "@/lib/product-start";
import { correctionKey, readCorrections, understandProduct } from "@/lib/product-understanding";
import { useAssetTabPath } from "./AssetTabs";
import { Understanding } from "./Understanding";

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

function GoalEditor({ data, readings, nowMs, overview }: Props) {
  const preferences = useOwnerPreferences();
  const tabPath = useAssetTabPath();
  const { asset } = data;
  const input = useId();
  const [saved, setSaved] = useState(() => readProductGoal(preferences, asset));
  const [draft, edit] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [history, setHistory] = useState(() => saved ? readCorrections(preferences.read(correctionKey(asset, saved))) : []);
  const assess = useRecommendationAssessor();
  const suggestion = overview && saved && "decisions" in data ? nextProductWork(data, saved, nowMs, assess) : null;
  const review = understandProduct(data, readings, nowMs, saved, history, suggestion);
  const result = review.plan;
  const editing = !overview && (!saved || draft !== null);
  const goal = draft ?? result.goal;
  if (overview && !saved) return null;
  if (!editing) return (
    <section className="min-w-0 space-y-2 rounded-xl border border-border bg-card p-4" aria-labelledby={input}>
      <div className="flex items-center justify-between gap-3">
        <h2 id={input} className="text-sm font-semibold">Your goal</h2>
        {overview ? <Link className="text-sm font-medium underline underline-offset-4" to={tabPath(asset.id, "sources")}>Edit goal</Link>
          : <Button variant="ghost" onClick={() => edit(saved)}>Edit goal</Button>}
      </div>
      <p className="break-words text-lg font-medium">{result.goal}</p>
      <NextCheck {...result} work={review.work} />
      {!overview && result.partial && <Link to={tabPath(asset.id, "overview")}
        className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4">
        Continue without more sources
      </Link>}
      <Understanding key={saved} review={review} history={history} save={(audience, reason) => {
        if (!saved || readProductGoal(preferences, asset) !== saved) return false;
        const key = correctionKey(asset, saved);
        if (JSON.stringify(readCorrections(preferences.read(key))) !== JSON.stringify(history)) return false;
        const updated = [...history, { audience, reason, at: nowMs, previous: result.next + " " + result.evidence }];
        const encoded = JSON.stringify(updated);
        preferences.write(key, encoded);
        if (preferences.read(key) !== encoded) return false;
        setHistory(updated);
        return true;
      }} />
    </section>
  );
  return (
    <form aria-labelledby={input + "-title"} className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4 sm:p-5"
      onSubmit={event => {
        event.preventDefault();
        if (!goal.trim() || goal.length > MAX_GOAL) return;
        preferences.write(productGoalKey(asset), goal.trim());
        const confirmed = readProductGoal(preferences, asset);
        setFailed(confirmed !== goal.trim());
        if (confirmed === goal.trim()) {
          setSaved(confirmed);
          setHistory(readCorrections(preferences.read(correctionKey(asset, confirmed))));
          edit(null);
        }
      }}>
      <div>
        <h2 id={input + "-title"} className="text-lg font-semibold">What should improve first?</h2>
        {result.purpose && !draft && <p className="break-words text-sm text-muted-foreground">Likely customer goal · {result.purpose}</p>}
      </div>
      <div className="max-w-2xl space-y-1.5">
        <label htmlFor={input} className="text-sm font-medium">Product goal *</label>
        <textarea id={input} required rows={2} className={fieldClass + " h-auto w-full resize-y py-2"} maxLength={MAX_GOAL}
          value={goal} onChange={event => { edit(event.target.value); setFailed(false); }} />
      </div>
      <NextCheck {...(draft !== null && goal.trim() !== saved
        ? understandProduct(data, readings, nowMs, goal.trim() || null, []).plan : result)} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button type="submit" disabled={!goal.trim() || goal.length > MAX_GOAL}>Save goal</Button>
        {saved && <Button type="button" variant="ghost" onClick={() => { edit(null); setFailed(false); }}>Cancel</Button>}
        <span className="text-xs text-muted-foreground">Saves in this browser for this sign-in. Publishing needs separate approval.</span>
      </div>
      {failed && <p role="alert" className="text-sm text-error">Couldn’t save the goal. Allow browser storage and try again.</p>}
    </form>
  );
}

const headings = { protect: "Check this first", check: "Check before acting", prepare: "Prepare a test", wait: "Wait for evidence" };

function NextCheck({ next, evidence, access, work }: ReturnType<typeof productStart> & {
  work?: ReturnType<typeof nextProductWork>;
}) {
  return <div className="max-w-3xl space-y-1 break-words border-l-2 border-primary pl-3 text-sm">
    <h3 className="font-semibold">{work ? headings[work.mode] : "First check"}</h3>
    {work && <p>{work.title}</p>}
    <p>{next}</p>
    <p className="text-muted-foreground">{evidence} {access}</p>
    {work && <p className="text-muted-foreground">{work.why} {work.stop}</p>}
    {work?.task && <Link className="inline-flex min-h-11 items-center font-medium underline underline-offset-4"
      to={taskPath(work.task.taskId)}>
      {work.task.status === "open" ? "Open existing task" : "Review previous task"} {work.task.taskId}
    </Link>}
  </div>;
}
