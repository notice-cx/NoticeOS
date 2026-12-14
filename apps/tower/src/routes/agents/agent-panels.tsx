import { formatHours, type ModelStats } from "@noticeos/contract/agent-stats";
import { AgentMark } from "@/components/AgentMark";
import { EmptyState } from "@/components/EmptyState";
import { eyebrowClass } from "@/components/surface/SectionLabel";
import { formatInt } from "@/lib/format";
import { cn } from "@/lib/utils";

/** The page's panels share one frame: flat, on a hairline ring. */
export const PANEL = "flex min-w-0 flex-col gap-4 rounded-xl bg-card p-4 sm:p-5 ring-1 ring-inset ring-border";

/** Active model groups, in name order: recent closes, work in progress,
 * blocked work and changes shipped. The shipped column shows only where the
 * task source records merges. */
export function WorkerRows({ workers, className }: { workers: readonly ModelStats[]; className?: string }) {
  const ceiling = Math.max(1, ...workers.flatMap(worker => worker.days));
  // An Ntasks older than the shipped counts leaves the field out.
  const shipped = workers.some(worker => (worker.shipped ?? null) !== null);
  return (
    <section aria-label="Work by model" data-agent-rows="" className={cn(PANEL, className)}>
      <h2 className={cn("m-0", eyebrowClass)}>Work by model</h2>
      {workers.length === 0 ? <EmptyState size="sm" title="No work in progress or closed in the last 7 days" /> : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm max-sm:table-fixed">
            <thead className="text-xs text-muted-foreground max-sm:sr-only">
              <tr><th scope="col" className="pb-2">Model</th>{shipped ? <th scope="col" className="pr-3 pb-2 text-right">Shipped, 7 days</th> : null}<th scope="col" className="pb-2 text-right">In progress</th><th scope="col" className="px-3 pb-2">Closed, 7 days</th><th scope="col" className="pb-2 text-right">Time to finish</th><th scope="col" className="pl-3 pb-2 text-right">Blocked</th></tr>
            </thead>
            <tbody>
              {workers.map(worker => (
                <tr key={worker.id} data-agent-row={worker.id} className="border-t border-border/70 max-sm:grid max-sm:grid-cols-2 max-sm:gap-3 max-sm:py-3 max-sm:[&>td]:p-0 max-sm:[&>td]:text-left">
                  <th scope="row" className="col-span-2 py-3 pr-3 font-semibold text-foreground max-sm:py-0">
                    <span className="flex min-w-0 items-center gap-2.5"><AgentMark name={worker.name} /><span>{worker.name}</span></span>
                  </th>
                  {shipped ? <td className="py-3 pr-3 text-right font-semibold tabular-nums"><PhoneLabel>Shipped, past week</PhoneLabel>{(worker.shipped ?? null) === null
                    ? <span className="font-normal text-muted-foreground">not measured</span> : formatInt(worker.shipped!)}</td> : null}
                  <td className="py-3 text-right tabular-nums"><PhoneLabel>In progress</PhoneLabel>{formatInt(worker.inHand)}</td>
                  <td className="px-3 py-3"><PhoneLabel>Closed, past week</PhoneLabel><span className="flex flex-wrap items-center gap-2"><span className="font-semibold tabular-nums">{formatInt(worker.week)}</span><DayTicks days={worker.days} ceiling={ceiling} label={`${worker.name}: closed a day, last 7 days`} /></span></td>
                  <td className="whitespace-nowrap py-3 text-right tabular-nums"><PhoneLabel>Time to finish</PhoneLabel>{worker.medianHours === null ? <span className="text-muted-foreground">not yet</span> : formatHours(worker.medianHours)}</td>
                  <td className={cn("py-3 pl-3 text-right tabular-nums", worker.blocked ? "font-semibold text-warn" : "text-muted-foreground")}><PhoneLabel>Blocked</PhoneLabel>{worker.blocked ? formatInt(worker.blocked) : "none"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function PhoneLabel({ children }: { children: string }) {
  return <span aria-hidden className="mb-1 block text-xs text-muted-foreground sm:hidden">{children}</span>;
}

/** Seven days of closes as a strip: yesterday in the win ink, today outlined while it counts. */
function DayTicks({ days, ceiling, label }: { days: readonly number[]; ceiling: number; label: string }) {
  return (
    <span role="img" aria-label={`${label}: ${days.join(", ")}`} className="flex h-6 w-[4.5rem] items-end gap-0.5 text-milestone">
      {days.map((count, index) => {
        const today = index === days.length - 1;
        return (
          <span key={index} aria-hidden className={cn("w-full rounded-t-[2px]",
            count === 0 ? "h-0.5 bg-muted-foreground/40" : today ? "outline-1 -outline-offset-1 outline-dashed outline-current" : index === days.length - 2 ? "bg-current" : "bg-spark/50")}
            style={count === 0 ? undefined : { height: `${Math.max(15, (count / ceiling) * 100)}%` }} />
        );
      })}
    </span>
  );
}
