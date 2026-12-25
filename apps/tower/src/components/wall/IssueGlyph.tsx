import { SEVERITY_SHAPE } from "@/components/SeverityDot";
import type { WallIssueSeverity } from "@/lib/wall-issues";

/** The severity as a shape, not only a colour: a circle for an error,
 * a triangle for a warning — the desk's `SeverityDot` shapes, one map. */
export function IssueGlyph({ severity, className }: { severity: WallIssueSeverity; className?: string }) {
  const Glyph = SEVERITY_SHAPE[severity];
  return (
    <Glyph
      className={`${severity === "error" ? "text-error" : "text-warn"} ${className ?? ""}`}
      aria-label={severity === "error" ? "Error" : "Warning"}
      role="img"
    />
  );
}
