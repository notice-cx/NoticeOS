import { useId, type ReactNode } from "react";
import { RangeSelector } from "@/components/surface/RangeSelector";
import { cn } from "@/lib/utils";
import { RANGES, useRange, type RangeDays } from "./useRange";

/** Only the contents of this section follow the selected period. */
export function PeriodSection({ label, children, className, comparison }: {
  label: string;
  children: ReactNode;
  comparison?: boolean;
  className?: string;
}) {
  const heading = useId();
  const { days, setDays } = useRange();
  return (
    <section data-selection-group="period" aria-labelledby={heading} className={cn(
      "flex min-w-0 flex-col gap-4 rounded-panel bg-card/50 p-4 ring-1 ring-inset ring-border @3xl:p-5",
      className,
    )}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 id={heading} className="text-base font-semibold tracking-tight">{label}</h2>
          {comparison && <span className="text-xs text-muted-foreground">vs prior {days} days</span>}
        </div>
        <RangeSelector label={label} value={days} options={RANGES}
          className="rounded-control bg-muted/75 p-1" onChange={(next) => setDays(next as RangeDays)} />
      </div>
      {children}
    </section>
  );
}
