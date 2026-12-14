import { sumMoneyFigures } from "@noticeos/contract/money";
import { useId, useState, type CSSProperties } from "react";
import { PROVENANCE_LABEL, costFamilyLabel, type CostProvenance, type FinancialCostLine, type RecurringCost } from "@shared/financials";
import { ChevronRight } from "lucide-react";
import { CostComparison } from "./CostComparison";
import { costSourceLabel } from "./cost-comparison";
import { StateChip, type StateChipProps, type StatusSubject } from "@/components/StateChip";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { formatMoney, formatPeriodMonthLong } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * How a cost figure came to be known, as a glyph. All four faces stay in the
 * quiet half of the palette: provenance is not severity. They separate on
 * weight and on the dot's shape rather than on hue, so the ladder reads the
 * same on a grayscale screen, from measured down to unaccounted-for.
 */
const PROVENANCE_CHIP: Readonly<Record<CostProvenance, Pick<StateChipProps, "tone" | "dot" | "attention">>> = Object.freeze({
  metered: { tone: "neutral", dot: "solid" },
  stated: { tone: "affirmative", dot: "solid" },
  amortized: { tone: "na", dot: "solid" },
  unclassified: { tone: "na", dot: "hollow", attention: true },
});

function ProvenanceChip({ provenance, subject }: { provenance: CostProvenance; subject: StatusSubject }) {
  const face = PROVENANCE_CHIP[provenance];
  return <StateChip subject={subject} label={PROVENANCE_LABEL[provenance]} tone={face.tone} dot={face.dot} attention={face.attention ?? false} />;
}

/**
 * The cost side of the month's equation, opened up: each line ranked by what
 * it costs, its length the share of the month's cost, with what it is for and
 * how the figure came to be known. Only a line with no source asks to be
 * looked at, so that warning always stays with the cost.
 */
export function CostComposition({
  lines,
  recurringCosts,
  period,
  className,
}: {
  lines: readonly FinancialCostLine[];
  recurringCosts: readonly RecurringCost[];
  period: string;
  className?: string;
}) {
  const id = useId();
  const comparisonId = useId();
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const total = sumMoneyFigures(lines.map((line) => ({ currency: line.currency, revenue: 0, cost: line.amount, net: -line.amount })));
  const ranked = [...lines].sort((a, b) => b.amount - a.amount);
  const first = ranked[0]?.provenance;
  const shared = ranked.length > 1 && first !== "unclassified" && ranked.every(line => line.provenance === first) ? first : null;
  return (
    <section aria-labelledby={id} data-cost-composition="" className={cn("@container flex min-w-0 flex-col gap-4 rounded-xl bg-card p-5 ring-1 ring-inset ring-border", className)}>
      <SectionLabel
        id={id}
        className="border-b border-border pb-3 [&_h2]:text-base"
        title="Where the cost goes"
        caption={<span className="tabular-nums">{formatMoney(total.cost, total.currency, { cents: true })} in {formatPeriodMonthLong(period)}</span>}
      >
        {shared && <ProvenanceChip provenance={shared} subject={`cost:all:${shared}`} />}
      </SectionLabel>
      <ul className="m-0 grid list-none gap-x-10 gap-y-3.5 p-0 @2xl:grid-cols-2">
        {ranked.map((line, index) => {
          const share = total.currency !== null && total.currency === line.currency && total.cost ? line.amount / total.cost : null;
          // A line with no source is named by what it is for; its chip says the rest.
          const named = costSourceLabel(line.source, recurringCosts);
          const family = costFamilyLabel(line.family);
          const label = named ?? family;
          return (
            <li key={`${line.family}:${line.source ?? "none"}:${line.currency}`} className="flex min-w-0 flex-col gap-1.5" data-cost-line-family={line.family}>
              <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="min-w-0 text-sm font-medium wrap-anywhere text-foreground" title={label} data-cost-source={line.source ?? ""}>
                  {label}
                  {line.rows > 1 ? <span className="ms-1.5 text-xs font-normal tabular-nums text-muted-foreground">×{line.rows}</span> : null}
                </span>
                <span className="min-w-0 text-sm font-semibold wrap-anywhere tabular-nums text-foreground">{formatMoney(line.amount, line.currency, { cents: true })}</span>
              </div>
              {(named !== null || !shared) && <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                {named !== null && <span className="text-xs wrap-anywhere text-muted-foreground" data-cost-family={line.family}>{family}</span>}
                {!shared && <span data-cost-type="">
                  <ProvenanceChip provenance={line.provenance} subject={`cost:${line.family}:${line.source ?? "none"}`} />
                </span>}
              </div>}
              {share !== null && <span aria-hidden className="h-2 overflow-hidden rounded-tag bg-viz-track">
                <span className="viz-grow-x block h-full bg-financial-cost/80" style={{ width: `${Math.max(0, share * 100)}%`, "--viz-i": index } as CSSProperties} />
              </span>}
            </li>
          );
        })}
      </ul>
      <details className="pt-1" onToggle={(event) => setComparisonOpen(event.currentTarget.open)}>
        <summary
          aria-expanded={comparisonOpen}
          aria-controls={comparisonId}
          className="flex min-h-11 w-full cursor-pointer list-none items-center gap-2 rounded-control bg-accent-soft px-3 text-start text-sm font-medium text-accent-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
        >
          <ChevronRight aria-hidden className={cn("size-4 shrink-0", comparisonOpen && "rotate-90")} />
          Compare with previous month
        </summary>
        <div id={comparisonId}>
          {comparisonOpen ? <CostComparison key={period} period={period} lines={lines} recurringCosts={recurringCosts} /> : null}
        </div>
      </details>
    </section>
  );
}
