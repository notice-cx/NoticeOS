import type { ReactNode } from "react";
import { SEVERITY_SHAPE } from "@/components/SeverityDot";
import { severityTextClass } from "@/lib/severity";
import { cn } from "@/lib/utils";

/** Words about overdue outcome checks inside a quiet line: the warning triangle
 * at the text's own size, then the words, so the colour is never the only sign. */
export function OverdueMark({ children, className }: { children: ReactNode; className?: string }) {
  const Glyph = SEVERITY_SHAPE.warn;
  return (
    <span className={cn(severityTextClass.warn, className)} data-check-state="overdue">
      <Glyph aria-hidden className="mr-1 inline-block size-[1em] align-[-0.125em]" />
      {children}
    </span>
  );
}
