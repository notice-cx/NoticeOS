import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { isAmber } from "@shared/freshness";
import type { WallNextUp } from "@shared/wall";
import { WORK_POLL_CADENCE_HOURS } from "@shared/work";
import { ProductCover } from "@/components/ProductCover";
import { Button } from "@/components/ui/button";
import type { SiteLine } from "@/lib/sites-index";
import { taskPath } from "@/lib/task-path";

/** The task snapshot ranks the most blocking work first and caps the list.
 * Never present its length as a total, or a stale request as still pending. */
export function PortfolioDecision({ next, lines, now }: { next?: WallNextUp | null; lines: SiteLine[]; now: number }) {
  if (!next || Date.parse(next.capturedAt) > now || isAmber(now, next.capturedAt, WORK_POLL_CADENCE_HOURS)) return null;
  const requests = next.decisions.filter(task => lines.some(line => line.card.id === task.asset));
  const first = requests[0];
  const card = lines.find(line => line.card.id === first?.asset)?.card;
  if (!first || !card) return null;
  return (
    <section aria-label="Your decision" className="flex min-w-0 items-stretch overflow-hidden rounded-panel bg-card ring-1 ring-inset ring-primary/25">
      <ProductCover id={card.id} name={card.displayName} className="w-1/5 max-w-52 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 sm:px-5 sm:py-4">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <p className="m-0 text-sm font-medium text-accent-text">
            {first.ask === "approve" ? "Approval needed" : "Decision needed"} · {card.displayName}
          </p>
          <h2 className="m-0 text-base font-semibold sm:text-xl">{first.title}</h2>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1">
          <Button asChild className="h-9 px-3">
            <Link to={taskPath(first.id, first.asset)}>Review <ArrowRight aria-hidden /></Link>
          </Button>
          {requests.length > 1 && <Link to="/tasks?view=waiting"
            className="inline-flex items-center text-label font-medium text-accent-text underline-offset-4 hover:underline max-sm:min-h-11">
            All decisions
          </Link>}
        </div>
      </div>
    </section>
  );
}
