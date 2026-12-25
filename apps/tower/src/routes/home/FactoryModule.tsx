import { useId, useState } from "react";
import { Link } from "react-router-dom";
import type { AssetCard } from "@shared/wall";
import type { WorkPayload } from "@shared/work";
import { overdueChecksText } from "@shared/watch-windows";
import { OverdueMark } from "@/components/OverdueMark";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { Button } from "@/components/ui/button";
import { AGENTS_WEEK_LINES, agentsWeek } from "@/lib/agents-week";
import { formatInt } from "@/lib/format";
import { taskPath } from "@/lib/task-path";
import { tabPath } from "@/routes/asset-detail/AssetTabs";

/** Recorded outcomes and task evidence, below the activity statistics. */
export function FactoryModule({ cards, work, nowMs }: { cards: readonly AssetCard[]; work: WorkPayload | null; nowMs: number }) {
  const listId = useId();
  const [all, setAll] = useState(false);
  const week = agentsWeek(cards, work, nowMs, Infinity);
  const more = week.latest.length - AGENTS_WEEK_LINES;
  const hasWatches = cards.some((card) => card.watches?.latest || (card.watches?.open ?? 0) > 0);
  if (!hasWatches && week.latest.length === 0) return null;
  return (
    <section aria-label="Work outcomes" className="flex flex-col gap-4" data-home-factory="">
      <SectionLabel title="Work outcomes"
        caption={hasWatches ? <>
          {formatInt(week.proven)} confirmed · {formatInt(week.watching)} being watched
          {week.checks.undated > 0 ? <> · {formatInt(week.checks.undated)} with no check date</> : null}
          {week.checks.overdue > 0 ? <> · <OverdueMark className="font-medium">{overdueChecksText(week.checks)}</OverdueMark></> : null}
        </> : undefined}
      />
      {week.latest.length > 0 ? (
        <ul id={listId} className="m-0 flex list-none flex-col gap-1.5 p-0" data-factory-latest="">
          {week.latest.slice(0, all ? undefined : AGENTS_WEEK_LINES).map((line, index) => (
            <li key={`${line.title}-${index}`} className="flex flex-wrap items-baseline gap-x-2 text-sm" data-factory-task={line.task}>
              {line.task ? (
                <Link to={taskPath(line.task, line.project)} className="text-foreground underline-offset-4 hover:underline">{line.title}</Link>
              ) : line.project && line.site ? (
                <Link to={tabPath(line.project, "activity")} className="text-foreground underline-offset-4 hover:underline">{line.site}</Link>
              ) : (
                <span className="text-foreground">{line.title}</span>
              )}
              <span className="text-xs text-muted-foreground">
                {line.task && line.site ? `${line.site} · ` : ""}
                {line.late ? <OverdueMark>{line.line}</OverdueMark> : line.line}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {more > 0 ? (
        <Button variant="outline" className="self-start" aria-controls={listId} aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${formatInt(more)} more`}
        </Button>
      ) : null}
    </section>
  );
}
