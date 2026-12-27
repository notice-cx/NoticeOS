import type { ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { SeverityDot } from "@/components/SeverityDot";
import type { StatusSubject } from "@/components/StateChip";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";

/** Why a read failed, in words, with the status beside them for whoever fixes
 * it, or no answer at all (the browser's fetch itself failed). */
export function readFailureReason(error: unknown): string {
  if (!(error instanceof ApiError)) return "No answer";
  const { status } = error;
  const cause = status >= 500 ? "Server error" : status === 404 ? "Not found"
    : status === 401 || status === 403 ? "No access" : "Request refused";
  return `${cause} · HTTP ${status}`;
}

export interface ReadFailedProps {
  /** What could not be loaded, as the page's own noun: "Couldn't load alerts". */
  title: string;
  /** What this state is about, drawn as `data-status-for`. */
  subject: StatusSubject;
  /** A fact naming which one, ahead of the reason (the asset page's id). */
  detail?: ReactNode;
  error: unknown;
  retrying: boolean;
  onRetry: () => void;
  /** `desk` sits where the page's first answer would; `wall` is the whole TV. */
  surface?: "desk" | "wall";
}

/**
 * A page whose first read failed: the error dot, what could not be loaded, why
 * as a fact, and Try again. A failed read never looks like loading or empty.
 * A page with a reading keeps it through a failed poll, so this is only ever
 * the first read; the Wall's poll keeps trying underneath it.
 */
export function ReadFailed({
  title,
  subject,
  detail,
  error,
  retrying,
  onRetry,
  surface = "desk",
}: ReadFailedProps) {
  const wall = surface === "wall";
  return (
    <div
      className={
        wall
          ? "wall-root grid min-h-screen place-items-center bg-background p-6"
          : "grid min-h-[40vh] flex-1 place-items-center"
      }
    >
      {/* The dot rides the title's line; the reason and the button hang under
          the title, so the eye reads mark → what → why → what to do. The TV's
          copy is read from across a room, so it is a step larger. */}
      <div
        role="status"
        data-read-failed={surface}
        data-status-for={subject}
        className={cn("grid grid-cols-[auto_1fr] items-center gap-x-2", wall ? "gap-y-2" : "gap-y-1")}
      >
        <SeverityDot severity="error" size={wall ? "lg" : "md"} title="Read failed" />
        <span className={cn("font-medium text-foreground", wall ? "text-2xl" : "text-base")}>{title}</span>
        <span className={cn("col-start-2 tabular-nums text-muted-foreground", wall ? "text-lg" : "text-sm")}>
          {detail ? <>{detail} · </> : null}
          {readFailureReason(error)}
        </span>
        <div className="col-start-2 pt-2">
          <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
            <RefreshCw className={cn("size-4", retrying && "animate-spin")} />
            {retrying ? "Retrying…" : "Try again"}
          </Button>
        </div>
      </div>
    </div>
  );
}
