import type * as React from "react";
import { Inbox } from "lucide-react";
import { cn } from "@/lib/utils";

export interface EmptyStateProps {
  title: React.ReactNode;
  hint?: React.ReactNode;
  /** `sm` is a list's own empty value under its heading: never louder than the heading. */
  size?: "default" | "sm";
  className?: string;
}

/** A designed empty state, never a blank tile or a spinner. */
export function EmptyState({ title, hint, size = "default", className }: EmptyStateProps) {
  const small = size === "sm";
  return (
    <div className={cn("flex items-start", small ? "py-1" : "gap-4 py-5", className)}>
      {!small && <span aria-hidden className="grid size-11 shrink-0 place-items-center rounded-control bg-accent-soft text-accent-text">
        <Inbox size={20} strokeWidth={1.6} />
      </span>}
      <div className="flex min-w-0 flex-col gap-1">
        <span className={cn("font-semibold text-foreground", small ? "text-sm" : "text-lg leading-snug tracking-tight")}>{title}</span>
        {hint ? <span className={cn("max-w-prose leading-relaxed text-muted-foreground", small ? "text-xs" : "text-sm")}>{hint}</span> : null}
      </div>
    </div>
  );
}
