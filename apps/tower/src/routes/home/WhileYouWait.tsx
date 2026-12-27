import { useState } from "react";
import { Link } from "react-router-dom";
import { BellRing } from "lucide-react";
import { siteAddress } from "@shared/first-run";
import type { Continuation, RunningMeasurement, TaskLine } from "@shared/return-recap";
import { remindAt, type SetAside } from "@shared/return-state";
import { nameList } from "@shared/site-noun";
import type { WorkItem } from "@shared/work";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { formatInt, formatUsd } from "@/lib/format";
import { taskPath } from "@/lib/task-path";
import type { WaitingRow } from "@/routes/assets/product-work";
import { dayLabel } from "./moment";
import { Entry, Rows, measurementLine } from "./ReturnRecap";

/** One person's reminders on their open decisions. */
export interface Reminders extends Omit<SetAside<WaitingRow>, "shown"> {
  remind: (row: WaitingRow, until: string) => Promise<unknown>;
  /** Ends a reminder, so its decision shows again. */
  end: (key: string) => Promise<unknown>;
}

const tasks = (count: number) => `${formatInt(count)} ${count === 1 ? "task" : "tasks"}`;

/** What waiting costs, from the task links and the estimate its card records:
 * neither is measured, so neither is called a loss. */
export function waitingCost({ held, heldWhole }: Continuation, card: WorkItem["card"]): string {
  const first = held.slice(0, 2).map((task) => `“${task.title}”`);
  const work = held.length > 0
    ? `Waiting holds up ${heldWhole === true ? "" : "at least "}${tasks(held.length)}: ${held.length > 2 ? `${first.join(", ")} and ${formatInt(held.length - 2)} more` : first.join(" and ")}.`
    : heldWhole === true ? "No other task waits for this answer."
      : heldWhole === false ? "None of the listed tasks waits for this answer, but the list is incomplete."
        : "The task read doesn’t say which tasks wait for this answer.";
  return card && card.valuePerMonth > 0
    ? `${work} Its card estimates ${formatUsd(card.valuePerMonth)} a month if it works, ${Math.round(card.likelihood * 100)}% likely.` : work;
}

const TIMES = [{ days: 1, label: "Tomorrow" }, { days: 3, label: "In 3 days" }, { days: 7, label: "In a week" }, { days: 14, label: "In 2 weeks" }];

/** Hides one decision from this person until a morning they pick. */
export function RemindMe({ nowMs, pick }: { nowMs: number; pick: (until: string) => void }) {
  const [open, setOpen] = useState(false);
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <Button variant="ghost" className="h-auto min-h-11 px-3 py-2"><BellRing aria-hidden />Remind me</Button>
    </PopoverTrigger>
    <PopoverContent aria-label="Remind me" className="flex w-64 flex-col gap-1 p-2 text-sm">
      <p className="m-0 px-2.5 pb-1 text-xs text-muted-foreground">Only hides it on your Home. Others still see it and can answer.</p>
      {TIMES.map(({ days, label }) => {
        const until = remindAt(days, nowMs);
        return <Button key={days} variant="ghost" size="sm" className="justify-between" onClick={() => { setOpen(false); pick(until); }}>
          {label}<span className="text-xs font-normal text-muted-foreground">{dayLabel(until)}, 9 AM</span>
        </Button>;
      })}
    </PopoverContent>
  </Popover>;
}

/** The decisions this person set aside, and when each comes back. */
export function SetAsideList({ aside, end }: Pick<Reminders, "aside" | "end">) {
  const [failed, setFailed] = useState(false);
  if (aside.length === 0) return null;
  return <details className="w-full text-sm">
    <summary className="cursor-pointer py-1 font-medium text-muted-foreground">Set aside ({formatInt(aside.length)})</summary>
    <ul className="m-0 list-none p-0">
      {aside.map(({ row, key, until }) => <li key={key} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
        <Link className="min-w-0 underline underline-offset-4" to={taskPath(row.item.id, row.asset)}>{row.item.choices?.question || row.item.title}</Link>
        <span className="text-xs text-muted-foreground">Back {dayLabel(until)}</span>
        <Button variant="outline" size="sm" onClick={() => { setFailed(false); end(key).catch(() => setFailed(true)); }}>Show now</Button>
      </li>)}
    </ul>
    {failed && <p role="alert" className="m-0 text-error">This reminder couldn’t be ended. Try again.</p>}
  </details>;
}

const TaskLines = ({ label, rows }: { label: string; rows: readonly TaskLine[] }) => rows.length === 0 ? null
  : <Rows label={label} rows={rows} limit={5} id={(task) => task.id} draw={(task) => <Entry to={taskPath(task.id, task.asset)} title={task.title} note={task.project} />} />;

/**
 * What goes on and what stops while the open decisions wait. Read from tasks in
 * progress, their links and the running checks: it says what is under way now,
 * never what will finish.
 */
export function WhatContinues({ continuation, measuring, open, onOpenChange }: {
  continuation: Continuation; measuring: readonly RunningMeasurement[]; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const { held, heldWhole, running, runningUnlisted, unclear, unread } = continuation;
  const nothing = running.length + runningUnlisted + unclear.length + measuring.length === 0;
  return <details className="w-full text-sm" open={open} onToggle={(event) => onOpenChange(event.currentTarget.open)} data-what-continues="">
    <summary className="cursor-pointer py-1 font-medium text-muted-foreground">What continues while you decide</summary>
    <div className="grid gap-x-10 gap-y-4 pt-2 @3xl:grid-cols-3">
      <div className="min-w-0 space-y-4 empty:hidden">
        {nothing && <p className="m-0">No task is in progress and no measurement is running.</p>}
        <TaskLines label="In progress, not waiting for you" rows={running} />
        <TaskLines label="In progress, but this read doesn’t say what they wait for" rows={unclear} />
        {runningUnlisted > 0 && <p className="m-0 text-muted-foreground">{tasks(runningUnlisted)} more in progress, not listed in this read.</p>}
      </div>
      {measuring.length > 0 && <Rows label="Still being measured" rows={measuring} limit={5} id={(row) => row.asset}
        draw={(row) => <Entry to={siteAddress(row.asset, "/activity")} title={row.product} note={measurementLine(row)} />} />}
      <div className="min-w-0 space-y-4">
        <TaskLines label="Waiting for your answers" rows={held} />
        {heldWhole !== true ? <p className="m-0 text-muted-foreground">{heldWhole === false ? "More tasks may wait for you: this read lists only some of them." : "This read doesn’t say for every task whether it waits for you."}</p>
          : held.length === 0 && <p className="m-0">No task waits for your answers.</p>}
        {unread.length > 0 && <p className="m-0 text-muted-foreground">Tasks couldn’t be read for {nameList(unread)}.</p>}
      </div>
    </div>
  </details>;
}
