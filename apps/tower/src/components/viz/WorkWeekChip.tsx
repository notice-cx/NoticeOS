import type { WeekMove } from "@shared/work";
import { DeltaChip } from "@/components/DeltaChip";
import { formatInt } from "@/lib/format";
import { cn } from "@/lib/utils";

/** What a week's closes are compared with. */
export const LAST_WEEK_BY_TODAY = "last week by today";

/**
 * A work figure's move as the kit's change chip: the arrow and the count, what
 * it is compared with in words, and how many entered the state over the week.
 * The tone follows the figure's better direction (`weekMove`); the arrow and
 * the words carry it without the colour. Nothing is drawn when the earlier
 * reading is unknown.
 */
export function WorkWeekChip({ move, against, added = null, className }: {
  move: WeekMove | null;
  against: string;
  added?: number | null;
  className?: string;
}) {
  if (!move) return null;
  const tone = move.verdict === "good" ? "positive" : move.verdict === "bad" ? "negative" : "neutral";
  const level = move.by === 0;
  const meaning = level ? `Level with ${against}` : `${formatInt(Math.abs(move.by))} ${move.by > 0 ? "more" : "fewer"} than ${against}`;
  return (
    <span className={cn("inline-flex flex-wrap items-baseline gap-x-1.5 text-xs tabular-nums", className)}>
      {/* A level week is said in words: a dash beside a zero reads as minus. */}
      <DeltaChip value={move.by} render={(size) => (level ? "level" : formatInt(size))} tone={tone} meaning={meaning} className="text-xs font-semibold" />
      <span className="text-muted-foreground">{level ? "with" : "vs"} {against}</span>
      {added !== null && added > 0 ? <span className="whitespace-nowrap text-muted-foreground" data-week-added="">· {formatInt(added)} added</span> : null}
    </span>
  );
}
