import { useId, useState } from "react";
import { CircleAlert } from "lucide-react";
import { Link } from "react-router-dom";
import type { PortfolioPlanEntry, PortfolioUrgency, PortfolioWait } from "@noticeos/contract/portfolio-selection";
import { sitePath } from "@shared/first-run";
import type { AssetCard, WallPayload } from "@shared/wall";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { readingAge } from "@/components/surface/FinishLine";
import { ReadingColumn } from "@/components/surface/SectionLayout";
import { Button } from "@/components/ui/button";
import { stakeLabel } from "@/components/viz/WhyItRanks";
import { formatCalendarDate, formatInt } from "@/lib/format";
import { taskPath } from "@/lib/task-path";
import { cn } from "@/lib/utils";
import { usePortfolioNext } from "./portfolio-next";

const URGENCY: Record<PortfolioUrgency, { word: string; tone: string }> = {
  incident: { word: "Customer problem", tone: "text-error" },
  risk: { word: "Possible problem", tone: "text-warn" },
  upkeep: { word: "Upkeep", tone: "text-secondary-foreground" },
  improvement: { word: "Improvement", tone: "text-secondary-foreground" },
};

const CONFIDENCE = { high: "High confidence", medium: "Medium confidence", low: "Low confidence" };

/** Rows shown before the rest is opened. */
const SHOWN = 3;

/** The one job Notice would do next across every product, why it goes first,
 * and what each other product waits for. Reading it changes nothing. */
export function PortfolioNext({ wall, nowMs, plan }: {
  wall: WallPayload;
  nowMs: number;
  plan?: readonly PortfolioPlanEntry[];
}) {
  const heading = useId();
  const [open, setOpen] = useState(false);
  const { selection, readAt } = usePortfolioNext({ wall, nowMs, enabled: true, plan });
  const cards = new Map(wall.assets.map(card => [card.id, card]));
  const next = selection?.next;
  const card = next && cards.get(next.productId);
  const waiting = selection?.waiting ?? [];
  const shown = open ? waiting : waiting.slice(0, SHOWN);

  return <section aria-labelledby={heading} className="@container" data-portfolio-next={next?.productId ?? ""}>
    <ReadingColumn className="flex flex-col gap-4 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h2 id={heading} className="text-base font-semibold">What to work on next</h2>
        {readAt && <span className="text-xs text-muted-foreground">{readingAge(readAt, nowMs)}</span>}
      </div>
      {!selection ? <p role="status" className="text-muted-foreground">Comparing your products…</p>
        : !next || !card ? <p className="text-muted-foreground">No work is ready on any product.</p>
        : <div className="flex min-w-0 items-start gap-4">
          <PropertyFavicon domain={card.id} icons={card.icons} displayName={card.displayName} className="hidden size-10 @md:flex" />
          <div className="min-w-0 space-y-2">
            <p className="flex flex-wrap items-center gap-x-2">
              <span className={cn("inline-flex items-center gap-1.5 font-medium", URGENCY[next.urgency].tone)}>
                {(next.urgency === "incident" || next.urgency === "risk") && <CircleAlert aria-hidden className="size-4" />}
                {URGENCY[next.urgency].word}
              </span>
              <span className="text-secondary-foreground">{next.name}</span>
            </p>
            <h3 className="text-pretty text-xl font-semibold leading-tight tracking-tight">{next.title}</h3>
            <p>{next.why}</p>
            {(next.evidence || next.usdPerMonth !== null) && <p className="text-muted-foreground">
              {next.evidence} {next.usdPerMonth !== null && <span className="tabular-nums">{stakeLabel(next.usdPerMonth)} a month, estimated.</span>}
            </p>}
            <p>{next.started ? "Somebody is already working on this. " : ""}{next.action} {next.stop}</p>
            <Confidence {...next} />
            <Button asChild variant="outline" className="min-h-11">
              <Link to={destination(next, card)}>{next.taskId ? `Open task ${next.taskId}` : `Open ${next.name}`}</Link>
            </Button>
          </div>
        </div>}
      {waiting.length > 0 && <div className="min-w-0">
        <h3 className="font-semibold">Waiting</h3>
        <ul className="divide-y divide-border">
          {shown.map(row => <Waiting key={row.productId} row={row} card={cards.get(row.productId)} />)}
        </ul>
        {waiting.length > SHOWN && <Button variant="ghost" className="-ms-2 min-h-11" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show fewer" : `Show all ${formatInt(waiting.length)} waiting`}
        </Button>}
      </div>}
    </ReadingColumn>
  </section>;
}

function destination({ taskId, productId }: { taskId: string | null; productId: string }, card: AssetCard): string {
  return taskId ? taskPath(taskId, productId) : sitePath(card);
}

function Confidence({ confidence, gaps }: { confidence: keyof typeof CONFIDENCE; gaps: readonly string[] }) {
  return <p className="text-muted-foreground"><span className="font-medium">{CONFIDENCE[confidence]}.</span> {gaps.join(" ")}</p>;
}

function Waiting({ row, card }: { row: PortfolioWait; card: AssetCard | undefined }) {
  const { reconsider: { on, when } } = row;
  return <li className="space-y-1 py-3" data-portfolio-waiting={row.productId}>
    <p>
      {card ? <Link to={destination(row, card)} className="font-medium underline-offset-4 hover:underline max-sm:-mt-2 max-sm:flex max-sm:min-h-11 max-sm:items-center">{row.name}</Link>
        : <span className="font-medium">{row.name}</span>}
      {row.title && <span className="text-secondary-foreground"><span aria-hidden className="max-sm:hidden"> · </span>{row.title}</span>}
    </p>
    <p className="text-muted-foreground">{row.why}</p>
    <p>Reconsidered {on && <span className="tabular-nums">on {formatCalendarDate(on)}, </span>}{when}.</p>
    {row.state !== "unread" && row.gaps.length > 0 && <Confidence {...row} />}
  </li>;
}
