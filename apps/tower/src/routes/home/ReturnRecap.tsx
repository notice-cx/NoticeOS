import { useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { TASK_RESOLUTION_LABELS } from "@noticeos/contract/task-resolution";
import type { RecapGap, ReturnRecap as Recap, RunningMeasurement } from "@shared/return-recap";
import { siteAddress } from "@shared/first-run";
import { nameList } from "@shared/site-noun";
import { actorName } from "@shared/tasks";
import { openCheckText } from "@shared/watch-windows";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { Button } from "@/components/ui/button";
import type { ReturnVisit } from "@/hooks/useReturnVisit";
import { OUTCOME_WORDS } from "@/lib/agents-week";
import { formatInt } from "@/lib/format";
import { taskPath } from "@/lib/task-path";
import { momentLabel } from "./moment";

const ROWS = 3;
const plural = (count: number, one: string, many = `${one}s`) => `${formatInt(count)} ${count === 1 ? one : many}`;

function gapText(gap: RecapGap, nowMs: number): string {
  if (gap.kind === "projects") return `Tasks couldn’t be read for ${nameList(gap.names)}.`;
  if (gap.kind === "closes") return "Tasks that closed soon after that visit may be missing.";
  if (gap.kind === "products") return `Products couldn’t be read again. They are shown as of ${momentLabel(gap.asOf, nowMs)}.`;
  if (gap.reading === "never" || gap.asOf === null) return gap.reading === "failed" ? "Tasks couldn’t be read, so changes to them are missing." : "No tasks have been read yet.";
  return `${gap.reading === "failed" ? "Tasks couldn’t be read again. They" : "Tasks"} were last read ${momentLabel(gap.asOf, nowMs)}, so later changes are missing.`;
}

/** One product's running checks in a line. */
export function measurementLine({ open, timing, checks }: RunningMeasurement): string {
  const running = plural(open, "check");
  if (checks.overdue > 1) return `${running} running, ${formatInt(checks.overdue)} overdue`;
  return timing ? `${running} running, ${openCheckText(timing)}` : `${running} running`;
}

function Group({ title, empty, children }: { title: string; empty: string | null; children?: ReactNode }) {
  return <section aria-label={title} className="flex min-w-0 flex-col gap-3">
    <h3 className="m-0 text-sm font-medium text-muted-foreground">{title}</h3>
    {empty === null ? children : <p className="m-0 text-sm text-secondary-foreground">{empty}</p>}
  </section>;
}

/** A short list that opens in place. */
export function Rows<Row>({ label, rows, draw, id, limit = ROWS }: {
  label?: string; rows: readonly Row[]; draw: (row: Row) => ReactNode; id: (row: Row) => string; limit?: number;
}) {
  const [open, setOpen] = useState(false);
  return <div className="min-w-0">
    {label && <h4 className="m-0 text-xs font-medium text-muted-foreground">{label}</h4>}
    <ul className="m-0 list-none p-0">
      {(open ? rows : rows.slice(0, limit)).map((row) => <li key={id(row)} className="min-w-0 border-b border-border/40 py-2 text-sm last:border-b-0">{draw(row)}</li>)}
    </ul>
    {rows.length > limit && <button type="button" onClick={() => setOpen((value) => !value)}
      className="py-2 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11">
      {open ? "Show fewer" : `Show ${formatInt(rows.length - limit)} more`}
    </button>}
  </div>;
}

export function Entry({ to, title, note }: { to: string; title: string; note: ReactNode }) {
  const { pathname, search } = useLocation();
  return <>
    <Link to={to} state={{ returnTo: pathname + search }} className="font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">{title}</Link>
    <span className="block text-xs text-muted-foreground">{note}</span>
  </>;
}

function Changed({ recap, nowMs }: { recap: Recap; nowMs: number }) {
  const { closed, closedCount, closedExact, answered, ended, problems } = recap.changed;
  if (closedCount + answered.length + ended.length + problems.length === 0) {
    return <Group title="What changed" empty={recap.gaps.length === 0 ? "Nothing closed, no result came in and no problem began." : "Nothing in what could be read."} />;
  }
  return <Group title="What changed" empty={null}>
    {problems.length > 0 && <Rows label="New problems, still open" rows={problems} id={(row) => row.key}
      draw={(row) => <Entry to="#home-problems" title={row.line} note={row.site} />} />}
    {ended.length > 0 && <Rows label="Results" rows={ended} id={(row) => row.asset}
      draw={(row) => <Entry to={siteAddress(row.asset, "/activity")} title={row.ref} note={`${OUTCOME_WORDS[row.outcome]} · ${row.product}`} />} />}
    {answered.length > 0 && <Rows label="Decisions answered" rows={answered} id={(row) => `${row.id} ${row.at}`}
      draw={(row) => <Entry to={taskPath(row.id, row.asset)} title={row.title} note={`${row.label} · ${actorName(row.by)}`} />} />}
    {closedCount > 0 && <details className="min-w-0 text-sm">
      <summary className="cursor-pointer py-1 font-medium">{closedExact ? plural(closedCount, "task") : `At least ${plural(closedCount, "task")}`} closed</summary>
      {closed.length > 0 && <Rows label={closed.length < closedCount ? `The newest ${formatInt(closed.length)}` : undefined} rows={closed} id={(row) => row.id}
        draw={(row) => <Entry to={taskPath(row.id, row.asset)} title={row.title}
          note={`${row.project} · ${row.resolution ? `${TASK_RESOLUTION_LABELS[row.resolution]} · ` : ""}${momentLabel(row.at, nowMs)}`} />} />}
    </details>}
  </Group>;
}

/**
 * What a person missed since their last visit to Home. Nothing changed is one
 * line. Otherwise three short lists stay until the person marks them as read,
 * and can be opened again for the rest of this visit.
 */
export function ReturnRecap({ visit, failed, nowMs }: { visit: ReturnVisit; failed: boolean; nowMs: number }) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const { recap, read, markRead } = visit;
  if (failed) return <p className="m-0 text-sm text-muted-foreground" data-home-return="failed">Your last visit couldn’t be read, so changes since then aren’t listed.</p>;
  if (!recap) return null;
  const gaps = recap.gaps.map((gap) => gapText(gap, nowMs)).join(" ");
  const since = <time dateTime={recap.since}>{momentLabel(recap.since, nowMs)}</time>;
  if (recap.quiet) return <p className="m-0 text-sm text-secondary-foreground" data-home-return="quiet">
    {recap.gaps.length === 0 ? "Nothing changed" : "No change was found"} since your last visit, {since}.
    {recap.measuring.length > 0 && ` ${plural(recap.measuring.length, "product")} ${recap.measuring.length === 1 ? "is" : "are"} still being measured.`}
    {gaps && ` ${gaps}`}
  </p>;

  const toggle = async () => {
    if (read) { setOpen((value) => !value); return; }
    if (!markRead) return;
    setSaving(true);
    try { await markRead(); setOpen(false); setUnsaved(false); } catch { setUnsaved(true); } finally { setSaving(false); }
  };
  const { decisions, measuring } = recap;
  // Tasks that are old or left a project out cannot say that nothing waits.
  const whole = !recap.gaps.some((gap) => gap.kind === "tasks" || gap.kind === "projects");
  const fresh = decisions?.rows.filter((row) => row.isNew).length ?? 0;
  return <section aria-labelledby="return-title" className="@container flex min-w-0 flex-col gap-4 border-y border-border/60 py-5 [overflow-wrap:anywhere]" data-home-return={read ? "read" : "open"}>
    <SectionLabel id="return-title" title="Since your last visit" caption={since}>
      {(read || markRead) && <Button variant="outline" size="sm" disabled={saving} onClick={() => void toggle()}>
        {!read ? "Mark as read" : open ? "Hide" : "Show again"}
      </Button>}
    </SectionLabel>
    {unsaved && !read && <p role="alert" className="m-0 text-sm text-error">This couldn’t be marked as read. Try again.</p>}
    {(!read || open) && <>
      {gaps && <p className="m-0 max-w-[70ch] text-sm text-secondary-foreground">{gaps}</p>}
      <div className="grid gap-x-10 gap-y-6 @2xl:grid-cols-2 @5xl:grid-cols-3">
        <Changed recap={recap} nowMs={nowMs} />
        <Group title="Still being measured" empty={measuring.length === 0 ? "No measurement is running." : null}>
          <Rows rows={measuring} id={(row) => row.asset} draw={(row) => <Entry to={siteAddress(row.asset, "/activity")} title={row.product} note={measurementLine(row)} />} />
        </Group>
        <Group title="Open decisions" empty={!decisions ? "No tasks have been read, so open decisions aren’t known." : decisions.total > 0 ? null : whole ? "No decision waits for you." : "None in what could be read."}>
          {decisions && <>
            <Rows label={fresh > 0 ? `${formatInt(fresh)} new` : undefined} rows={decisions.rows} id={(row) => `${row.asset} ${row.item.id}`} draw={(row) => <Entry to={taskPath(row.item.id, row.asset)}
              title={row.item.choices?.question || row.item.title} note={<>{row.isNew && <b className="font-semibold text-accent-text">New · </b>}{row.project}</>} />} />
            <Link to="/tasks?view=waiting" className="self-start text-xs font-medium text-muted-foreground hover:text-foreground hover:underline max-sm:min-h-11">
              {decisions.total === 1 ? "Open the decision →" : `All ${formatInt(decisions.total)} decisions →`}
            </Link>
          </>}
        </Group>
      </div>
    </>}
  </section>;
}
