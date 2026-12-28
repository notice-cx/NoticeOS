import { ArrowRight } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { cn } from "@/lib/utils";
import type { WallNextUp } from "@shared/wall";
import type { WorkPayload } from "@shared/work";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { ReadingColumn } from "@/components/surface/SectionLayout";
import { Button } from "@/components/ui/button";
import type { SiteLine } from "@/lib/sites-index";
import { useCustomerServer } from "@/lib/browser-context";
import { taskPath } from "@/lib/task-path";
import { tasksOutdated } from "@shared/task-age";
import { waitingRows } from "./product-work";

/** The wall ranks the most blocking work first. A newer task read uses the
 * same order as Home. Both lists are capped, so neither length is a total. */
export function PortfolioDecision({ next, lines, work, now }: {
  next?: WallNextUp | null; lines: SiteLine[]; work?: WorkPayload; now: number;
}) {
  const customer = useCustomerServer();
  const current = next && Date.parse(next.capturedAt) <= now && !tasksOutdated(next.capturedAt, now, customer);
  const requests = (current && (!work?.capturedAt || Date.parse(next.capturedAt) >= Date.parse(work.capturedAt))
    ? next.decisions
    : waitingRows(work).map(({ item, asset }) => ({
      id: item.id, asset, ask: item.issueType === "gate" ? "approve" : "choose", title: item.choices?.question || item.title,
    }))).filter(task => lines.some(line => line.card.id === task.asset));
  const first = requests[0];
  const card = lines.find(line => line.card.id === first?.asset)?.card;
  if (!first || !card) return null;
  return <ProductRequest
    label={first.ask === "approve" ? "Approval needed" : "Decision needed"}
    card={card}
    question={first.title}
    to={taskPath(first.id, first.asset)}
    all={requests.length > 1 ? { label: "All decisions", to: "/tasks?view=waiting" } : undefined}
  />;
}

/** On the product page, the heading above already carries the product's art. */
export function ProductRequest({ label, card, question, to, all }: {
  label: string;
  card?: SiteLine["card"];
  question: string;
  to: string;
  all?: { label: string; to: string };
}) {
  const { pathname, search } = useLocation();
  return (
    <section aria-label={card ? "Your decision" : "Needs attention"} className="@container">
      <ReadingColumn className="flex flex-wrap items-center gap-x-5 gap-y-3 py-2">
        <div className="flex min-w-0 items-center gap-4">
          {card && <PropertyFavicon domain={card.id} icons={card.icons} displayName={card.displayName} className="hidden size-10 @md:flex" />}
          <div className="min-w-0 max-w-xl [overflow-wrap:anywhere]">
            <p className="text-sm font-medium text-accent-text">{label}{card && ` · ${card.displayName}`}</p>
            <h2 className={cn("text-pretty font-semibold leading-tight", card ? "mt-0.5 text-base tracking-tight" : "mt-1.5 text-xl tracking-[-0.035em] @3xl:text-[1.625rem]")}>{question}</h2>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <Button asChild className="min-h-11 gap-2 px-4">
            <Link to={to} state={{ returnTo: pathname + search }}>Review <ArrowRight aria-hidden /></Link>
          </Button>
          {all && <Link to={all.to}
            className="inline-flex min-h-11 items-center text-sm font-medium text-accent-text underline-offset-4 hover:underline">
            {all.label}
          </Link>}
        </div>
      </ReadingColumn>
    </section>
  );
}
