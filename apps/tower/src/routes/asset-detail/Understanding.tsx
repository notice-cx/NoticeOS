import { useState } from "react";
import { Link } from "react-router-dom";
import {
  correctionDays, correctionEnd, defaultCorrectionDays, MAX_NOTE,
  type CorrectionDays, type CorrectionInput, type PausedTask,
} from "@shared/product-goal";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { formatCalendarDate } from "@/lib/format";
import { useProductTaskPath } from "@/lib/product-task-links";
import { audiences, compareReviews, corrections, type Correction, type ProductReview } from "@/lib/product-understanding";

type Draft = Omit<CorrectionInput, "previous">;
interface Props {
  review: ProductReview;
  history: Correction[];
  hosted: boolean;
  saving: boolean;
  version: number;
  preview: (draft: Draft) => ProductReview;
  save: (draft: Draft, expect: number) => boolean | Promise<boolean>;
}

const durations: Record<CorrectionDays, string> = { 1: "One day", 7: "Seven days", 30: "30 days", 90: "90 days" };
const day = (at: number) => formatCalendarDate(new Date(at).toISOString().slice(0, 10));

export function Understanding({ review, history, preview, save, hosted, saving, version }: Props) {
  const { observations, active, agent, later, until, plan, paused, tasks } = review;
  const [draft, setDraft] = useState<Draft & { expect: number } | null>(null);
  const [error, setError] = useState(false);
  const change = (fields: Partial<Draft>) => setDraft(current => current && { ...current, ...fields });
  function edit() {
    setDraft({
      expect: version, audience: active?.audience ?? audiences[0], reason: active?.reason ?? "measurement", note: active?.note,
      days: correctionDays.find(days => active && correctionEnd(active) - active.at === days * 86_400_000) ?? defaultCorrectionDays,
    });
  }
  async function submit({ expect, ...input }: Draft & { expect: number }) {
    const result = save({ ...input, note: input.note?.trim() || undefined }, expect);
    const ok = typeof result === "boolean" ? result : await result;
    setError(!ok);
    if (ok) setDraft(null);
  }
  return <>
    {until && paused.length > 0 && <section aria-label="Paused tasks" className="max-w-3xl space-y-2 text-sm">
      <h3 className="font-semibold">Paused by the correction</h3>
      <PausedTasks tasks={paused} />
      <p className="text-xs text-muted-foreground">
        Paused until {formatCalendarDate(until)}, or until you undo the correction. Notice doesn’t change these tasks in Ntasks.
      </p>
    </section>}
    <details className="max-w-3xl space-y-3 border-t border-border text-sm">
      <summary className="cursor-pointer py-3 font-medium">Why this check?</summary>
      {observations.length ? <ul className="space-y-2">
        {observations.map(item => <li key={item.source} className="break-words">
          <span className="font-medium">{item.source}</span>
          <time className="ml-2 text-xs text-muted-foreground" dateTime={item.day}>{formatCalendarDate(item.day)}</time>
          <p className="text-muted-foreground">{item.detail}</p>
        </li>)}
      </ul> : <p className="text-muted-foreground">Waiting for the first reports.</p>}
      {observations.length > 0 && <p className="break-words"><span className="font-medium">Likely customer goal</span> · {plan.purpose}</p>}
      <details className="border-t border-border/60">
        <summary className="cursor-pointer py-3 font-medium">Proposed agent instructions</summary>
        <p className="break-words">{agent.instruction}</p>
        <p className="mt-1 pb-3 text-xs text-muted-foreground">Inspect only. Publishing needs separate approval.</p>
      </details>
      {active && until && <div className="space-y-1">
        <p role="status">{active.audience} · {corrections[active.reason].label} · Until {formatCalendarDate(until)}</p>
        {active.note && <p className="break-words text-muted-foreground">“{active.note}”</p>}
        {later && <p className="break-words"><span className="font-medium">After that</span> · {later}</p>}
        {tasks === "unread" && <p className="text-muted-foreground">Open tasks couldn’t be read, so a task it pauses may be missing here.</p>}
      </div>}
      {draft ? <form className="space-y-3" onSubmit={event => { event.preventDefault(); void submit(draft); }}>
        <label className="block space-y-1">
          <span>What should Notice account for?</span>
          <select className={fieldClass + " block w-full"} value={draft.reason ?? undefined}
            onChange={event => change({ reason: event.target.value as keyof typeof corrections })}>
            {Object.entries(corrections).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
          </select>
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span>Who does this affect?</span>
            <select className={fieldClass + " block w-full"} value={draft.audience}
              onChange={event => change({ audience: event.target.value as Correction["audience"] })}>
              {audiences.map(audience => <option key={audience}>{audience}</option>)}
            </select>
          </label>
          <label className="block space-y-1">
            <span>How long does it apply?</span>
            <select className={fieldClass + " block w-full"} value={draft.days}
              onChange={event => change({ days: Number(event.target.value) as CorrectionDays })}>
              {correctionDays.map(days => <option key={days} value={days}>{durations[days]}</option>)}
            </select>
          </label>
        </div>
        <label className="block space-y-1">
          <span>In your own words (optional)</span>
          <textarea className={fieldClass + " block w-full resize-y"} rows={2} maxLength={MAX_NOTE} value={draft.note ?? ""}
            onChange={event => change({ note: event.target.value })} />
        </label>
        <Effects before={review} after={preview(draft)} hosted={hosted} />
        <Button type="submit" disabled={saving}>Save correction</Button>
        <Button variant="ghost" type="button" disabled={saving} onClick={() => { setDraft(null); setError(false); }}>Cancel</Button>
      </form> : <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={saving} onClick={edit}>{active ? "Edit correction" : "Correct this"}</Button>
        {active && <Button variant="ghost" disabled={saving}
          onClick={() => void submit({ audience: active.audience, reason: null, expect: version })}>Undo correction</Button>}
      </div>}
      {error && <p role="alert" className="text-error">{hosted
        ? "Couldn’t save. Reload to check for changes." : "Couldn’t save. Reload and check browser storage."}</p>}
      {history.length > 0 && <details>
        <summary className="cursor-pointer py-3 font-medium">Correction history</summary>
        <ol className="space-y-3">{history.slice().reverse().map((entry, index) =>
          <li key={index} className="break-words">
            {day(entry.at)} · {entry.audience} · {entry.reason
              ? `${corrections[entry.reason].label} · Until ${day(correctionEnd(entry))}` : "Undone"}
            {entry.note && <p>“{entry.note}”</p>}
            <p className="text-muted-foreground">Previous check · {entry.previous}</p>
          </li>)}</ol>
      </details>}
    </details>
  </>;
}

function PausedTasks({ tasks }: { tasks: readonly PausedTask[] }) {
  const taskPath = useProductTaskPath();
  return <ul className="space-y-2">{tasks.map(task => <li key={task.taskId} className="break-words">
    <Link className="inline-flex items-center font-medium underline underline-offset-4 max-sm:min-h-11" to={taskPath(task.taskId)}>{task.taskId}</Link>
    {task.title && <span> · {task.title}</span>}
    <p className="text-muted-foreground">{task.why}</p>
  </li>)}</ul>;
}

function Effects({ before, after, hosted }: { before: ProductReview; after: ProductReview; hosted: boolean }) {
  const { next, later, until, tasks, paused, continuing, resumed } = compareReviews(before, after);
  const ids = (list: readonly { taskId: string }[]) => list.map(task => task.taskId).join(", ");
  return <section aria-label="What saving changes" aria-live="polite" className="space-y-2 border-l-2 border-border pl-3">
    <h4 className="font-semibold">What saving changes</h4>
    {until && <p>Applies to this goal until {formatCalendarDate(until)} {hosted ? "across this workspace." : "in this browser and sign-in."}
      {before.active && " It replaces the current correction."}</p>}
    <p className="break-words"><span className="font-medium">Next check</span> · {next ?? "Stays the same."}</p>
    {later && <p className="break-words"><span className="font-medium">After that</span> · {later}</p>}
    {tasks === "elsewhere" ? <p>Overview shows which open tasks this would pause.</p>
      : tasks === "unread" ? <p>Open tasks couldn’t be read, so this can’t show which would pause.</p>
      : paused.length ? <div className="space-y-1">
        <p className="font-medium">Pauses {paused.length === 1 ? "one open task" : `${paused.length} open tasks`}</p>
        <PausedTasks tasks={paused} />
      </div> : <p>Pauses no open task.</p>}
    {resumed.length > 0 && <p className="break-words"><span className="font-medium">No longer paused</span> · {ids(resumed)}</p>}
    {continuing.length > 0 && <p className="break-words"><span className="font-medium">Not affected</span> · {ids(continuing)}</p>}
    <p className="text-xs text-muted-foreground">Publishing still needs separate approval.</p>
  </section>;
}
